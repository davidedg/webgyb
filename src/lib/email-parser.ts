import { simpleParser } from 'mailparser';
import { DatabaseManager } from './database';
import path from 'path';

export interface ParsedEmail {
    subject: string;
    from: string;
    to: string;
    date: Date;
    text?: string;
    html?: string;
    uid: string;
    attachments?: {
        filename: string;
        contentType: string;
        size: number;
    }[];
}

// Takes the raw bytes: each MIME part declares its own charset, so decoding the
// whole file up front would corrupt 8-bit messages that are not UTF-8
export async function parseEml(emlContent: Buffer): Promise<ParsedEmail> {
    const parsed = await simpleParser(emlContent);
    return {
        subject: parsed.subject || '',
        from: Array.isArray(parsed.from) ? parsed.from[0]?.text || '' : parsed.from?.text || '',
        to: Array.isArray(parsed.to) ? parsed.to.map(addr => addr.text).join(', ') : parsed.to?.text || '',
        date: parsed.date || new Date(),
        text: parsed.text,
        html: parsed.html || parsed.textAsHtml,
        uid: '',
        attachments: parsed.attachments?.map(att => ({
            filename: att.filename || 'unnamed',
            contentType: att.contentType,
            size: att.size
        }))
    };
}

// Source text for the "Original" view. A message has no single charset (each MIME
// part declares its own), so decode line by line: valid UTF-8 stays as it is, the
// other lines use the first non-UTF-8 charset declared in the message.
export function decodeEmlSource(emlContent: Buffer): string {
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
    try {
        return strictUtf8.decode(emlContent);
    } catch {
        // Contains 8-bit text in another charset, or invalid bytes
    }

    // latin1 maps every byte to one character, so nothing is lost here
    const raw = emlContent.toString('latin1');
    let fallback = new TextDecoder('utf-8');
    for (const [, charset] of raw.matchAll(/charset\s*=\s*["']?([\w.:-]+)/gi)) {
        if (/^(utf-?8|us-ascii)$/i.test(charset)) continue;
        try {
            fallback = new TextDecoder(charset);
            break;
        } catch {
            // Unknown charset name: try the next one
        }
    }

    return raw.split('\n').map(line => {
        if (!/[\x80-\xff]/.test(line)) return line;
        const bytes = Buffer.from(line, 'latin1');
        try {
            return strictUtf8.decode(bytes);
        } catch {
            return fallback.decode(bytes);
        }
    }).join('\n');
}

export function getEmlPath(messageFilename: string): string {
    const db = DatabaseManager.getInstance();
    const currentAccount = db.getCurrentAccount();
    if (!currentAccount) {
        throw new Error('No account selected');
    }
    
    return path.join(
        process.env.GYB_ACCOUNTS_DIR || './accounts',
        currentAccount,
        messageFilename
    );
} 