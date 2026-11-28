import 'dotenv/config'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState
} from '@whiskeysockets/baileys'

const port = Number(process.env.PORT || 3000)
const authDirectory = process.env.AUTH_DIRECTORY || 'auth_info_baileys'
const botName = process.env.BOT_NAME || 'WhatsApp Bot'
const phoneNumber = (process.env.WA_PHONE_NUMBER || process.env.PAIRING_PHONE_NUMBER || '').replace(/\D/g, '')
const respondToGroups = (process.env.RESPOND_TO_GROUPS || 'false').toLowerCase() === 'true'

const crockfordAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function generatePairingCode() {
    let code = ''
    for (let index = 0; index < 8; index += 1) {
        code += crockfordAlphabet[randomBytes(1)[0] % crockfordAlphabet.length]
    }
    return code
}

const configuredPairingCode = (process.env.PAIRING_CODE || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
const pairingCode = configuredPairingCode || generatePairingCode()

let pairingCodeRequested = false

const fallbackReplies = [
    'Hello! How can I help you today? 👋',
    'Hi there! Thanks for your message. 😊',
    'Good to hear from you! What would you like to know?',
    'Hey! I am here and ready to help. 💡',
    'Thanks for contacting me! How may I assist?',
    'Hi! You have reached the automated assistant.'
]

function getReplies() {
    if (!process.env.BOT_REPLIES) return fallbackReplies

    try {
        const replies = JSON.parse(process.env.BOT_REPLIES)
        return Array.isArray(replies) && replies.length
            ? replies.map((reply) => String(reply).trim()).filter(Boolean)
            : fallbackReplies
    } catch (error) {
        console.error('BOT_REPLIES must be a valid JSON array:', error.message)
        return fallbackReplies
    }
}

const replies = getReplies()

function getRandomReply() {
    return replies[Math.floor(Math.random() * replies.length)]
}

function getIncomingText(message) {
    const content = message.message
    if (!content) return ''

    return content.conversation
        || content.extendedTextMessage?.text
        || content.imageMessage?.caption
        || content.videoMessage?.caption
        || ''
}

const server = http.createServer((request, response) => {
    if (request.url === '/health') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ status: 'ok', bot: botName }))
        return
    }

    response.writeHead(200, { 'Content-Type': 'text/plain' })
    response.end(`${botName} is running`)
})

server.listen(port, '0.0.0.0', () => {
    console.log(`${botName} is listening on port ${port}`)
})

async function clearInvalidSession() {
    try {
        await rm(authDirectory, { recursive: true, force: true })
        pairingCodeRequested = false
        console.log(`Cleared invalid session data from ${authDirectory}.`)
    } catch (error) {
        console.error('Could not clear invalid session data:', error.message || error)
    }
}

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(authDirectory)

    const sock = makeWASocket({ auth: state })

    if (!state.creds.registered) {
        if (!phoneNumber) {
            console.error('Set WA_PHONE_NUMBER to the WhatsApp number, including country code, for example: 2348012345678')
        } else if (pairingCode.length !== 8) {
            console.error('PAIRING_CODE must contain exactly 8 alphanumeric characters.')
        } else if (!pairingCodeRequested) {
            pairingCodeRequested = true

            setTimeout(async () => {
                try {
                    const returnedCode = await sock.requestPairingCode(phoneNumber, pairingCode)
                    console.log('====================================')
                    console.log(`WhatsApp pairing code: ${returnedCode}`)
                    console.log('Enter it immediately in WhatsApp → Linked Devices → Link with phone number')
                    console.log('Do not copy a pairing code from an earlier Render log.')
                    console.log('====================================')
                } catch (error) {
                    pairingCodeRequested = false
                    console.error('Could not generate a pairing code:', error.message || error)
                }
            }, 5000)
        }
    }

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut

            console.log(
                'Connection closed.',
                'Status:', statusCode,
                'Reason:', lastDisconnect?.error?.message || lastDisconnect?.error,
                'Reconnecting:', shouldReconnect
            )

            if (statusCode === 401) {
                console.log('The stored session is invalid. Clearing it before pairing again.')
                clearInvalidSession().finally(() => {
                    setTimeout(connectToWhatsApp, 3000)
                })
            } else if (shouldReconnect) {
                setTimeout(connectToWhatsApp, 3000)
            } else {
                console.log('WhatsApp explicitly logged out. Set up pairing again after the auth session is cleared.')
            }
        } else if (connection === 'open') {
            pairingCodeRequested = false
            console.log(`${botName} is connected to WhatsApp.`)
        }
    })

    sock.ev.on('messages.upsert', async (event) => {
        if (event.type !== 'notify') return

        for (const message of event.messages) {
            if (message.key.fromMe) continue

            const remoteJid = message.key.remoteJid
            if (!remoteJid) continue

            if (!respondToGroups && remoteJid.endsWith('@g.us')) continue

            const incomingText = getIncomingText(message)
            let reply = getRandomReply()

            if (/^(help|menu|commands)$/i.test(incomingText.trim())) {
                reply = 'Available commands:\n• help — show commands\n• ping — check bot status'
            } else if (/^ping$/i.test(incomingText.trim())) {
                reply = 'Pong! The bot is online. ✅'
            }

            console.log(`Replying to ${remoteJid}: ${incomingText || '[non-text message]'}`)

            await sock.sendMessage(remoteJid, { text: reply }, { quoted: message })
        }
    })

    sock.ev.on('creds.update', saveCreds)
}

connectToWhatsApp().catch((error) => {
    console.error('Failed to start WhatsApp bot:', error)
    process.exitCode = 1
})