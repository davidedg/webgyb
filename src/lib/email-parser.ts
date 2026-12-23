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

// Decoder for a charset declared in a message; null if the name is unknown
function decoderFor(charset: string): TextDecoder | null {
    try {
        return new TextDecoder(charset);
    } catch {
        return null;
    }
}

// Source text for the "Original" view. A message has no single charset (each MIME
// part declares its own), so decode line by line: valid UTF-8 stays as it is, the
// other lines use the charset declared in the headers of the part they belong to.
export function decodeEmlSource(emlContent: Buffer): string {
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
    try {
        return strictUtf8.decode(emlContent);
    } catch {
        // Contains 8-bit text in another charset, or invalid bytes
    }

    // latin1 maps every byte to one character, so nothing is lost here
    const raw = emlContent.toString('latin1');
    const charsetPattern = /charset\s*=\s*["']?([\w.:-]+)/i;
    const boundaries = new Set(
        Array.from(raw.matchAll(/boundary\s*=\s*(?:"([^"\r\n]+)"|([^\s;"]+))/gi), match => `--${match[1] ?? match[2]}`)
    );

    // For text outside any declared charset, such as 8-bit message headers:
    // the first charset in the message that is not UTF-8
    let fallback = new TextDecoder('utf-8');
    for (const [, charset] of raw.matchAll(new RegExp(charsetPattern, 'gi'))) {
        const decoder = /^(utf-?8|us-ascii)$/i.test(charset) ? null : decoderFor(charset);
        if (decoder) {
            fallback = decoder;
            break;
        }
    }

    let partDecoder: TextDecoder | null = null;
    let inHeaders = true;
    let embedsMessage = false;

    return raw.split('\n').map(line => {
        const content = line.trimEnd();
        if (boundaries.has(content) || boundaries.has(content.replace(/--$/, ''))) {
            partDecoder = null;
            inHeaders = true;
            embedsMessage = false;
        } else if (inHeaders && content === '') {
            // An attached message (message/rfc822) starts with its own headers
            inHeaders = embedsMessage;
            embedsMessage = false;
        } else if (inHeaders) {
            const charset = charsetPattern.exec(line)?.[1];
            if (charset && !/^us-ascii$/i.test(charset)) partDecoder = decoderFor(charset);
            if (/^content-type:\s*message\/rfc822/i.test(line)) embedsMessage = true;
        }

        if (!/[\x80-\xff]/.test(line)) return line;
        const bytes = Buffer.from(line, 'latin1');
        try {
            return strictUtf8.decode(bytes);
        } catch {
            return (partDecoder ?? fallback).decode(bytes);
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