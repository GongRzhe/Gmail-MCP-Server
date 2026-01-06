#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { google } from 'googleapis';
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { OAuth2Client } from 'google-auth-library';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import open from 'open';
import os from 'os';
import {createEmailMessage, createEmailWithNodemailer} from "./utl.js";
import { createLabel, updateLabel, deleteLabel, listLabels, findLabelByName, getOrCreateLabel, GmailLabel } from "./label-manager.js";
import { createFilter, listFilters, getFilter, deleteFilter, filterTemplates, GmailFilterCriteria, GmailFilterAction } from "./filter-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Configuration paths
const CONFIG_DIR = path.join(os.homedir(), '.gmail-mcp');
const OAUTH_PATH = process.env.GMAIL_OAUTH_PATH || path.join(CONFIG_DIR, 'gcp-oauth.keys.json');
const ACCOUNTS_DIR = path.join(CONFIG_DIR, 'accounts');
const DEFAULT_ACCOUNT_PATH = path.join(CONFIG_DIR, 'default-account.txt');
const DEBUG_LOG_PATH = path.join(CONFIG_DIR, 'debug.log');

// Debug logger
function debugLog(message: string) {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] ${message}\n`;
    fs.appendFileSync(DEBUG_LOG_PATH, logMessage);
    console.error(message);
}

// Multi-account storage
interface AccountInfo {
    email: string;
    oauth2Client: OAuth2Client;
}

const accounts: Map<string, AccountInfo> = new Map();
let defaultAccount: string | null = null;
let oauthKeys: any = null;

// Type definitions for Gmail API responses
interface GmailMessagePart {
    partId?: string;
    mimeType?: string;
    filename?: string;
    headers?: Array<{
        name: string;
        value: string;
    }>;
    body?: {
        attachmentId?: string;
        size?: number;
        data?: string;
    };
    parts?: GmailMessagePart[];
}

interface EmailAttachment {
    id: string;
    filename: string;
    mimeType: string;
    size: number;
}

interface EmailContent {
    text: string;
    html: string;
}

function extractEmailContent(messagePart: GmailMessagePart): EmailContent {
    let textContent = '';
    let htmlContent = '';

    if (messagePart.body && messagePart.body.data) {
        const content = Buffer.from(messagePart.body.data, 'base64').toString('utf8');
        if (messagePart.mimeType === 'text/plain') {
            textContent = content;
        } else if (messagePart.mimeType === 'text/html') {
            htmlContent = content;
        }
    }

    if (messagePart.parts && messagePart.parts.length > 0) {
        for (const part of messagePart.parts) {
            const { text, html } = extractEmailContent(part);
            if (text) textContent += text;
            if (html) htmlContent += html;
        }
    }

    return { text: textContent, html: htmlContent };
}

function getCredentialsPath(accountId: string): string {
    return path.join(ACCOUNTS_DIR, `${accountId}.json`);
}

function sanitizeAccountId(email: string): string {
    return email.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
}

async function loadOAuthKeys() {
    const localOAuthPath = path.join(process.cwd(), 'gcp-oauth.keys.json');

    if (fs.existsSync(localOAuthPath)) {
        fs.copyFileSync(localOAuthPath, OAUTH_PATH);
    }

    if (!fs.existsSync(OAUTH_PATH)) {
        console.error('Error: OAuth keys file not found. Please place gcp-oauth.keys.json in current directory or', CONFIG_DIR);
        process.exit(1);
    }

    const keysContent = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
    oauthKeys = keysContent.installed || keysContent.web;

    if (!oauthKeys) {
        console.error('Error: Invalid OAuth keys file format.');
        process.exit(1);
    }
}

function createOAuth2Client(callbackUrl: string = "http://localhost:3000/oauth2callback"): OAuth2Client {
    return new OAuth2Client(
        oauthKeys.client_id,
        oauthKeys.client_secret,
        callbackUrl
    );
}

async function loadAllAccounts() {
    // Create directories if needed
    if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    if (!fs.existsSync(ACCOUNTS_DIR)) {
        fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
    }

    // Load default account preference
    if (fs.existsSync(DEFAULT_ACCOUNT_PATH)) {
        defaultAccount = fs.readFileSync(DEFAULT_ACCOUNT_PATH, 'utf8').trim();
    }

    // Load all account credentials
    const files = fs.readdirSync(ACCOUNTS_DIR);
    debugLog(`[Gmail MCP] Loading accounts from ${ACCOUNTS_DIR}, found ${files.length} files`);
    for (const file of files) {
        if (file.endsWith('.json')) {
            const accountId = file.replace('.json', '');
            const credPath = path.join(ACCOUNTS_DIR, file);
            debugLog(`[Gmail MCP] Loading account: ${accountId}`);
            try {
                const credentials = JSON.parse(fs.readFileSync(credPath, 'utf8'));
                debugLog(`[Gmail MCP] Credentials loaded for ${accountId}, has tokens: ${!!credentials.access_token}, ${!!credentials.refresh_token}`);
                const oauth2Client = createOAuth2Client();
                oauth2Client.setCredentials(credentials);
                debugLog(`[Gmail MCP] OAuth client created and credentials set for ${accountId}`);

                // Get email for this account
                const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
                try {
                    const profile = await gmail.users.getProfile({ userId: 'me' });
                    const email = profile.data.emailAddress || accountId;
                    accounts.set(email, { email, oauth2Client });
                    debugLog(`[Gmail MCP] Successfully loaded account: ${email}`);

                    // Set first account as default if none set
                    if (!defaultAccount) {
                        defaultAccount = email;
                        fs.writeFileSync(DEFAULT_ACCOUNT_PATH, email);
                    }
                } catch (e: any) {
                    debugLog(`[Gmail MCP] Failed to load account ${accountId}: ${e.message}`);
                }
            } catch (e: any) {
                debugLog(`[Gmail MCP] Failed to parse credentials for ${accountId}: ${e.message}`);
            }
        }
    }
    debugLog(`[Gmail MCP] Loaded ${accounts.size} accounts, default: ${defaultAccount}`);

    // Migration: load old single-account credentials if exists and no accounts loaded
    const oldCredPath = path.join(CONFIG_DIR, 'credentials.json');
    if (accounts.size === 0 && fs.existsSync(oldCredPath)) {
        try {
            const credentials = JSON.parse(fs.readFileSync(oldCredPath, 'utf8'));
            const oauth2Client = createOAuth2Client();
            oauth2Client.setCredentials(credentials);

            const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
            const profile = await gmail.users.getProfile({ userId: 'me' });
            const email = profile.data.emailAddress || 'default';

            // Save to new location
            const accountId = sanitizeAccountId(email);
            fs.writeFileSync(getCredentialsPath(accountId), JSON.stringify(credentials));

            accounts.set(email, { email, oauth2Client });
            defaultAccount = email;
            fs.writeFileSync(DEFAULT_ACCOUNT_PATH, email);

            console.log(`Migrated existing account: ${email}`);
        } catch (e) {
            console.error('Failed to migrate old credentials:', e);
        }
    }
}

async function authenticateNewAccount(): Promise<string> {
    const oauth2Client = createOAuth2Client();
    const server = http.createServer();
    server.listen(3000);

    return new Promise<string>((resolve, reject) => {
        const authUrl = oauth2Client.generateAuthUrl({
            access_type: 'offline',
            scope: [
                'https://www.googleapis.com/auth/gmail.modify',
                'https://www.googleapis.com/auth/gmail.settings.basic'
            ],
        });

        console.log('Please visit this URL to authenticate:', authUrl);
        open(authUrl);

        server.on('request', async (req, res) => {
            if (!req.url?.startsWith('/oauth2callback')) return;

            const url = new URL(req.url, 'http://localhost:3000');
            const code = url.searchParams.get('code');

            if (!code) {
                res.writeHead(400);
                res.end('No code provided');
                reject(new Error('No code provided'));
                return;
            }

            try {
                const { tokens } = await oauth2Client.getToken(code);
                oauth2Client.setCredentials(tokens);

                // Get email address for this account
                const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
                const profile = await gmail.users.getProfile({ userId: 'me' });
                const email = profile.data.emailAddress!;

                // Save credentials
                const accountId = sanitizeAccountId(email);
                fs.writeFileSync(getCredentialsPath(accountId), JSON.stringify(tokens));

                // Add to accounts map
                accounts.set(email, { email, oauth2Client });

                // Set as default if first account
                if (!defaultAccount) {
                    defaultAccount = email;
                    fs.writeFileSync(DEFAULT_ACCOUNT_PATH, email);
                }

                res.writeHead(200);
                res.end(`Authentication successful for ${email}! You can close this window.`);
                server.close();
                resolve(email);
            } catch (error) {
                res.writeHead(500);
                res.end('Authentication failed');
                reject(error);
            }
        });
    });
}

function getAccountClient(accountEmail?: string): { gmail: any, email: string } {
    debugLog(`[Gmail MCP] getAccountClient called with accountEmail: ${accountEmail || 'undefined'}`);
    debugLog(`[Gmail MCP] Current defaultAccount: ${defaultAccount}`);
    debugLog(`[Gmail MCP] Accounts Map size: ${accounts.size}, keys: ${Array.from(accounts.keys()).join(', ')}`);

    let email = accountEmail || defaultAccount;

    if (!email) {
        debugLog(`[Gmail MCP] ERROR: No account specified and no default account set`);
        throw new Error('No account specified and no default account set. Use add_gmail_account first.');
    }

    const account = accounts.get(email);
    if (!account) {
        const available = Array.from(accounts.keys()).join(', ');
        debugLog(`[Gmail MCP] ERROR: Account "${email}" not found. Available: ${available || 'none'}`);
        throw new Error(`Account "${email}" not found. Available accounts: ${available || 'none'}`);
    }

    debugLog(`[Gmail MCP] Account found: ${account.email}, has oauth2Client: ${!!account.oauth2Client}`);
    const gmail = google.gmail({ version: 'v1', auth: account.oauth2Client });
    debugLog(`[Gmail MCP] Gmail client created for ${account.email}`);
    return { gmail, email: account.email };
}

// Schema definitions - add account parameter to all
const AccountParam = z.string().optional().describe("Email address of the account to use. If not specified, uses the default account.");

const SendEmailSchema = z.object({
    account: AccountParam,
    to: z.array(z.string()).describe("List of recipient email addresses"),
    subject: z.string().describe("Email subject"),
    body: z.string().describe("Email body content (used for text/plain or when htmlBody not provided)"),
    htmlBody: z.string().optional().describe("HTML version of the email body"),
    mimeType: z.enum(['text/plain', 'text/html', 'multipart/alternative']).optional().default('text/plain').describe("Email content type"),
    cc: z.array(z.string()).optional().describe("List of CC recipients"),
    bcc: z.array(z.string()).optional().describe("List of BCC recipients"),
    threadId: z.string().optional().describe("Thread ID to reply to"),
    inReplyTo: z.string().optional().describe("Message ID being replied to"),
    attachments: z.array(z.string()).optional().describe("List of file paths to attach to the email"),
});

const ReadEmailSchema = z.object({
    account: AccountParam,
    messageId: z.string().describe("ID of the email message to retrieve"),
});

const SearchEmailsSchema = z.object({
    account: AccountParam,
    query: z.string().describe("Gmail search query (e.g., 'from:example@gmail.com')"),
    maxResults: z.number().optional().describe("Maximum number of results to return"),
});

const ModifyEmailSchema = z.object({
    account: AccountParam,
    messageId: z.string().describe("ID of the email message to modify"),
    labelIds: z.array(z.string()).optional().describe("List of label IDs to apply"),
    addLabelIds: z.array(z.string()).optional().describe("List of label IDs to add to the message"),
    removeLabelIds: z.array(z.string()).optional().describe("List of label IDs to remove from the message"),
});

const DeleteEmailSchema = z.object({
    account: AccountParam,
    messageId: z.string().describe("ID of the email message to delete"),
});

const ListEmailLabelsSchema = z.object({
    account: AccountParam,
}).describe("Retrieves all available Gmail labels");

const CreateLabelSchema = z.object({
    account: AccountParam,
    name: z.string().describe("Name for the new label"),
    messageListVisibility: z.enum(['show', 'hide']).optional(),
    labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
}).describe("Creates a new Gmail label");

const UpdateLabelSchema = z.object({
    account: AccountParam,
    id: z.string().describe("ID of the label to update"),
    name: z.string().optional().describe("New name for the label"),
    messageListVisibility: z.enum(['show', 'hide']).optional(),
    labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
}).describe("Updates an existing Gmail label");

const DeleteLabelSchema = z.object({
    account: AccountParam,
    id: z.string().describe("ID of the label to delete"),
}).describe("Deletes a Gmail label");

const GetOrCreateLabelSchema = z.object({
    account: AccountParam,
    name: z.string().describe("Name of the label to get or create"),
    messageListVisibility: z.enum(['show', 'hide']).optional(),
    labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
}).describe("Gets an existing label by name or creates it if it doesn't exist");

const BatchModifyEmailsSchema = z.object({
    account: AccountParam,
    messageIds: z.array(z.string()).describe("List of message IDs to modify"),
    addLabelIds: z.array(z.string()).optional(),
    removeLabelIds: z.array(z.string()).optional(),
    batchSize: z.number().optional().default(50),
});

const BatchDeleteEmailsSchema = z.object({
    account: AccountParam,
    messageIds: z.array(z.string()).describe("List of message IDs to delete"),
    batchSize: z.number().optional().default(50),
});

const CreateFilterSchema = z.object({
    account: AccountParam,
    criteria: z.object({
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        query: z.string().optional(),
        negatedQuery: z.string().optional(),
        hasAttachment: z.boolean().optional(),
        excludeChats: z.boolean().optional(),
        size: z.number().optional(),
        sizeComparison: z.enum(['unspecified', 'smaller', 'larger']).optional()
    }),
    action: z.object({
        addLabelIds: z.array(z.string()).optional(),
        removeLabelIds: z.array(z.string()).optional(),
        forward: z.string().optional()
    })
}).describe("Creates a new Gmail filter");

const ListFiltersSchema = z.object({
    account: AccountParam,
}).describe("Retrieves all Gmail filters");

const GetFilterSchema = z.object({
    account: AccountParam,
    filterId: z.string().describe("ID of the filter to retrieve")
}).describe("Gets details of a specific Gmail filter");

const DeleteFilterSchema = z.object({
    account: AccountParam,
    filterId: z.string().describe("ID of the filter to delete")
}).describe("Deletes a Gmail filter");

const CreateFilterFromTemplateSchema = z.object({
    account: AccountParam,
    template: z.enum(['fromSender', 'withSubject', 'withAttachments', 'largeEmails', 'containingText', 'mailingList']),
    parameters: z.object({
        senderEmail: z.string().optional(),
        subjectText: z.string().optional(),
        searchText: z.string().optional(),
        listIdentifier: z.string().optional(),
        sizeInBytes: z.number().optional(),
        labelIds: z.array(z.string()).optional(),
        archive: z.boolean().optional(),
        markAsRead: z.boolean().optional(),
        markImportant: z.boolean().optional()
    })
}).describe("Creates a filter using a pre-defined template");

const DownloadAttachmentSchema = z.object({
    account: AccountParam,
    messageId: z.string().describe("ID of the email message containing the attachment"),
    attachmentId: z.string().describe("ID of the attachment to download"),
    filename: z.string().optional(),
    savePath: z.string().optional(),
});

// New account management schemas
const ListAccountsSchema = z.object({}).describe("Lists all configured Gmail accounts");

const AddAccountSchema = z.object({}).describe("Add a new Gmail account via OAuth authentication");

const RemoveAccountSchema = z.object({
    email: z.string().describe("Email address of the account to remove"),
}).describe("Remove a Gmail account");

const SetDefaultAccountSchema = z.object({
    email: z.string().describe("Email address to set as default account"),
}).describe("Set the default Gmail account");

// Main function
async function main() {
    await loadOAuthKeys();

    if (process.argv[2] === 'auth') {
        const email = await authenticateNewAccount();
        console.log(`Authentication completed successfully for: ${email}`);
        process.exit(0);
    }

    await loadAllAccounts();

    // Server implementation
    const server = new Server({
        name: "gmail-multi",
        version: "2.0.0",
        capabilities: {
            tools: {},
        },
    });

    // Tool handlers
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
            // Account management tools (NEW)
            {
                name: "list_gmail_accounts",
                description: "Lists all configured Gmail accounts and shows which is the default",
                inputSchema: zodToJsonSchema(ListAccountsSchema),
            },
            {
                name: "add_gmail_account",
                description: "Add a new Gmail account via OAuth authentication",
                inputSchema: zodToJsonSchema(AddAccountSchema),
            },
            {
                name: "remove_gmail_account",
                description: "Remove a Gmail account from the configured accounts",
                inputSchema: zodToJsonSchema(RemoveAccountSchema),
            },
            {
                name: "set_default_gmail_account",
                description: "Set which Gmail account to use by default when no account is specified",
                inputSchema: zodToJsonSchema(SetDefaultAccountSchema),
            },
            // Original tools with account support
            {
                name: "send_email",
                description: "Sends a new email (optionally specify which account to send from)",
                inputSchema: zodToJsonSchema(SendEmailSchema),
            },
            {
                name: "draft_email",
                description: "Draft a new email",
                inputSchema: zodToJsonSchema(SendEmailSchema),
            },
            {
                name: "read_email",
                description: "Retrieves the content of a specific email",
                inputSchema: zodToJsonSchema(ReadEmailSchema),
            },
            {
                name: "search_emails",
                description: "Searches for emails using Gmail search syntax",
                inputSchema: zodToJsonSchema(SearchEmailsSchema),
            },
            {
                name: "modify_email",
                description: "Modifies email labels (move to different folders)",
                inputSchema: zodToJsonSchema(ModifyEmailSchema),
            },
            {
                name: "delete_email",
                description: "Permanently deletes an email",
                inputSchema: zodToJsonSchema(DeleteEmailSchema),
            },
            {
                name: "list_email_labels",
                description: "Retrieves all available Gmail labels",
                inputSchema: zodToJsonSchema(ListEmailLabelsSchema),
            },
            {
                name: "batch_modify_emails",
                description: "Modifies labels for multiple emails in batches",
                inputSchema: zodToJsonSchema(BatchModifyEmailsSchema),
            },
            {
                name: "batch_delete_emails",
                description: "Permanently deletes multiple emails in batches",
                inputSchema: zodToJsonSchema(BatchDeleteEmailsSchema),
            },
            {
                name: "create_label",
                description: "Creates a new Gmail label",
                inputSchema: zodToJsonSchema(CreateLabelSchema),
            },
            {
                name: "update_label",
                description: "Updates an existing Gmail label",
                inputSchema: zodToJsonSchema(UpdateLabelSchema),
            },
            {
                name: "delete_label",
                description: "Deletes a Gmail label",
                inputSchema: zodToJsonSchema(DeleteLabelSchema),
            },
            {
                name: "get_or_create_label",
                description: "Gets an existing label by name or creates it if it doesn't exist",
                inputSchema: zodToJsonSchema(GetOrCreateLabelSchema),
            },
            {
                name: "create_filter",
                description: "Creates a new Gmail filter with custom criteria and actions",
                inputSchema: zodToJsonSchema(CreateFilterSchema),
            },
            {
                name: "list_filters",
                description: "Retrieves all Gmail filters",
                inputSchema: zodToJsonSchema(ListFiltersSchema),
            },
            {
                name: "get_filter",
                description: "Gets details of a specific Gmail filter",
                inputSchema: zodToJsonSchema(GetFilterSchema),
            },
            {
                name: "delete_filter",
                description: "Deletes a Gmail filter",
                inputSchema: zodToJsonSchema(DeleteFilterSchema),
            },
            {
                name: "create_filter_from_template",
                description: "Creates a filter using a pre-defined template for common scenarios",
                inputSchema: zodToJsonSchema(CreateFilterFromTemplateSchema),
            },
            {
                name: "download_attachment",
                description: "Downloads an email attachment to a specified location",
                inputSchema: zodToJsonSchema(DownloadAttachmentSchema),
            },
        ],
    }))

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;

        async function handleEmailAction(action: "send" | "draft", validatedArgs: any) {
            const { gmail, email: fromEmail } = getAccountClient(validatedArgs.account);
            let message: string;

            try {
                if (validatedArgs.attachments && validatedArgs.attachments.length > 0) {
                    message = await createEmailWithNodemailer(validatedArgs);

                    if (action === "send") {
                        const encodedMessage = Buffer.from(message).toString('base64')
                            .replace(/\+/g, '-')
                            .replace(/\//g, '_')
                            .replace(/=+$/, '');

                        const result = await gmail.users.messages.send({
                            userId: 'me',
                            requestBody: {
                                raw: encodedMessage,
                                ...(validatedArgs.threadId && { threadId: validatedArgs.threadId })
                            }
                        });

                        return {
                            content: [{
                                type: "text",
                                text: `Email sent successfully from ${fromEmail} with ID: ${result.data.id}`,
                            }],
                        };
                    } else {
                        const encodedMessage = Buffer.from(message).toString('base64')
                            .replace(/\+/g, '-')
                            .replace(/\//g, '_')
                            .replace(/=+$/, '');

                        const response = await gmail.users.drafts.create({
                            userId: 'me',
                            requestBody: {
                                message: {
                                    raw: encodedMessage,
                                    ...(validatedArgs.threadId && { threadId: validatedArgs.threadId })
                                },
                            },
                        });
                        return {
                            content: [{
                                type: "text",
                                text: `Email draft created in ${fromEmail} with ID: ${response.data.id}`,
                            }],
                        };
                    }
                } else {
                    message = createEmailMessage(validatedArgs);
                    const encodedMessage = Buffer.from(message).toString('base64')
                        .replace(/\+/g, '-')
                        .replace(/\//g, '_')
                        .replace(/=+$/, '');

                    const messageRequest: any = { raw: encodedMessage };
                    if (validatedArgs.threadId) {
                        messageRequest.threadId = validatedArgs.threadId;
                    }

                    if (action === "send") {
                        const response = await gmail.users.messages.send({
                            userId: 'me',
                            requestBody: messageRequest,
                        });
                        return {
                            content: [{
                                type: "text",
                                text: `Email sent successfully from ${fromEmail} with ID: ${response.data.id}`,
                            }],
                        };
                    } else {
                        const response = await gmail.users.drafts.create({
                            userId: 'me',
                            requestBody: { message: messageRequest },
                        });
                        return {
                            content: [{
                                type: "text",
                                text: `Email draft created in ${fromEmail} with ID: ${response.data.id}`,
                            }],
                        };
                    }
                }
            } catch (error: any) {
                throw error;
            }
        }

        async function processBatches<T, U>(
            items: T[],
            batchSize: number,
            processFn: (batch: T[]) => Promise<U[]>
        ): Promise<{ successes: U[], failures: { item: T, error: Error }[] }> {
            const successes: U[] = [];
            const failures: { item: T, error: Error }[] = [];

            for (let i = 0; i < items.length; i += batchSize) {
                const batch = items.slice(i, i + batchSize);
                try {
                    const results = await processFn(batch);
                    successes.push(...results);
                } catch (error) {
                    for (const item of batch) {
                        try {
                            const result = await processFn([item]);
                            successes.push(...result);
                        } catch (itemError) {
                            failures.push({ item, error: itemError as Error });
                        }
                    }
                }
            }

            return { successes, failures };
        }

        try {
            switch (name) {
                // NEW: Account management tools
                case "list_gmail_accounts": {
                    const accountList = Array.from(accounts.entries()).map(([email, info]) => {
                        const isDefault = email === defaultAccount;
                        return `${isDefault ? '→ ' : '  '}${email}${isDefault ? ' (default)' : ''}`;
                    });

                    return {
                        content: [{
                            type: "text",
                            text: accounts.size === 0
                                ? "No accounts configured. Use add_gmail_account to add one."
                                : `Configured accounts (${accounts.size}):\n${accountList.join('\n')}`,
                        }],
                    };
                }

                case "add_gmail_account": {
                    try {
                        const email = await authenticateNewAccount();
                        return {
                            content: [{
                                type: "text",
                                text: `Successfully added account: ${email}`,
                            }],
                        };
                    } catch (error: any) {
                        return {
                            content: [{
                                type: "text",
                                text: `Failed to add account: ${error.message}`,
                            }],
                        };
                    }
                }

                case "remove_gmail_account": {
                    const validatedArgs = RemoveAccountSchema.parse(args);
                    const email = validatedArgs.email;

                    if (!accounts.has(email)) {
                        return {
                            content: [{
                                type: "text",
                                text: `Account not found: ${email}`,
                            }],
                        };
                    }

                    // Remove credentials file
                    const accountId = sanitizeAccountId(email);
                    const credPath = getCredentialsPath(accountId);
                    if (fs.existsSync(credPath)) {
                        fs.unlinkSync(credPath);
                    }

                    // Remove from map
                    accounts.delete(email);

                    // Update default if needed
                    if (defaultAccount === email) {
                        const remaining = Array.from(accounts.keys());
                        defaultAccount = remaining.length > 0 ? remaining[0] : null;
                        if (defaultAccount) {
                            fs.writeFileSync(DEFAULT_ACCOUNT_PATH, defaultAccount);
                        } else if (fs.existsSync(DEFAULT_ACCOUNT_PATH)) {
                            fs.unlinkSync(DEFAULT_ACCOUNT_PATH);
                        }
                    }

                    return {
                        content: [{
                            type: "text",
                            text: `Removed account: ${email}`,
                        }],
                    };
                }

                case "set_default_gmail_account": {
                    const validatedArgs = SetDefaultAccountSchema.parse(args);
                    const email = validatedArgs.email;

                    if (!accounts.has(email)) {
                        const available = Array.from(accounts.keys()).join(', ');
                        return {
                            content: [{
                                type: "text",
                                text: `Account not found: ${email}. Available: ${available || 'none'}`,
                            }],
                        };
                    }

                    defaultAccount = email;
                    fs.writeFileSync(DEFAULT_ACCOUNT_PATH, email);

                    return {
                        content: [{
                            type: "text",
                            text: `Default account set to: ${email}`,
                        }],
                    };
                }

                case "send_email":
                case "draft_email": {
                    const validatedArgs = SendEmailSchema.parse(args);
                    const action = name === "send_email" ? "send" : "draft";
                    return await handleEmailAction(action, validatedArgs);
                }

                case "read_email": {
                    const validatedArgs = ReadEmailSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const response = await gmail.users.messages.get({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        format: 'full',
                    });

                    const headers = response.data.payload?.headers || [];
                    const subject = headers.find((h: any) => h.name?.toLowerCase() === 'subject')?.value || '';
                    const from = headers.find((h: any) => h.name?.toLowerCase() === 'from')?.value || '';
                    const to = headers.find((h: any) => h.name?.toLowerCase() === 'to')?.value || '';
                    const date = headers.find((h: any) => h.name?.toLowerCase() === 'date')?.value || '';
                    const threadId = response.data.threadId || '';

                    const { text, html } = extractEmailContent(response.data.payload as GmailMessagePart || {});
                    let body = text || html || '';
                    const contentTypeNote = !text && html ? '[Note: HTML-formatted email]\n\n' : '';

                    const attachments: EmailAttachment[] = [];
                    const processAttachmentParts = (part: GmailMessagePart) => {
                        if (part.body && part.body.attachmentId) {
                            attachments.push({
                                id: part.body.attachmentId,
                                filename: part.filename || `attachment-${part.body.attachmentId}`,
                                mimeType: part.mimeType || 'application/octet-stream',
                                size: part.body.size || 0
                            });
                        }
                        if (part.parts) {
                            part.parts.forEach(processAttachmentParts);
                        }
                    };

                    if (response.data.payload) {
                        processAttachmentParts(response.data.payload as GmailMessagePart);
                    }

                    const attachmentInfo = attachments.length > 0 ?
                        `\n\nAttachments (${attachments.length}):\n` +
                        attachments.map(a => `- ${a.filename} (${Math.round(a.size/1024)} KB, ID: ${a.id})`).join('\n') : '';

                    return {
                        content: [{
                            type: "text",
                            text: `Thread ID: ${threadId}\nSubject: ${subject}\nFrom: ${from}\nTo: ${to}\nDate: ${date}\n\n${contentTypeNote}${body}${attachmentInfo}`,
                        }],
                    };
                }

                case "search_emails": {
                    const validatedArgs = SearchEmailsSchema.parse(args);
                    const { gmail, email: accountEmail } = getAccountClient(validatedArgs.account);

                    const response = await gmail.users.messages.list({
                        userId: 'me',
                        q: validatedArgs.query,
                        maxResults: validatedArgs.maxResults || 10,
                    });

                    const messages = response.data.messages || [];
                    const results = await Promise.all(
                        messages.map(async (msg: any) => {
                            const detail = await gmail.users.messages.get({
                                userId: 'me',
                                id: msg.id!,
                                format: 'metadata',
                                metadataHeaders: ['Subject', 'From', 'Date'],
                            });
                            const headers = detail.data.payload?.headers || [];
                            return {
                                id: msg.id,
                                subject: headers.find((h: any) => h.name === 'Subject')?.value || '',
                                from: headers.find((h: any) => h.name === 'From')?.value || '',
                                date: headers.find((h: any) => h.name === 'Date')?.value || '',
                            };
                        })
                    );

                    return {
                        content: [{
                            type: "text",
                            text: `Results from ${accountEmail}:\n\n` + results.map(r =>
                                `ID: ${r.id}\nSubject: ${r.subject}\nFrom: ${r.from}\nDate: ${r.date}\n`
                            ).join('\n'),
                        }],
                    };
                }

                case "modify_email": {
                    const validatedArgs = ModifyEmailSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const requestBody: any = {};
                    if (validatedArgs.labelIds) requestBody.addLabelIds = validatedArgs.labelIds;
                    if (validatedArgs.addLabelIds) requestBody.addLabelIds = validatedArgs.addLabelIds;
                    if (validatedArgs.removeLabelIds) requestBody.removeLabelIds = validatedArgs.removeLabelIds;

                    await gmail.users.messages.modify({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        requestBody: requestBody,
                    });

                    return {
                        content: [{
                            type: "text",
                            text: `Email ${validatedArgs.messageId} labels updated successfully`,
                        }],
                    };
                }

                case "delete_email": {
                    const validatedArgs = DeleteEmailSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    await gmail.users.messages.delete({
                        userId: 'me',
                        id: validatedArgs.messageId,
                    });

                    return {
                        content: [{
                            type: "text",
                            text: `Email ${validatedArgs.messageId} deleted successfully`,
                        }],
                    };
                }

                case "list_email_labels": {
                    const validatedArgs = ListEmailLabelsSchema.parse(args);
                    const { gmail, email: accountEmail } = getAccountClient(validatedArgs.account);

                    const labelResults = await listLabels(gmail);

                    return {
                        content: [{
                            type: "text",
                            text: `Labels for ${accountEmail} (${labelResults.count.total} total):\n\n` +
                                "System Labels:\n" +
                                labelResults.system.map((l: GmailLabel) => `${l.id}: ${l.name}`).join('\n') +
                                "\n\nUser Labels:\n" +
                                labelResults.user.map((l: GmailLabel) => `${l.id}: ${l.name}`).join('\n')
                        }],
                    };
                }

                case "batch_modify_emails": {
                    const validatedArgs = BatchModifyEmailsSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);
                    const messageIds = validatedArgs.messageIds;
                    const batchSize = validatedArgs.batchSize || 50;

                    const requestBody: any = {};
                    if (validatedArgs.addLabelIds) requestBody.addLabelIds = validatedArgs.addLabelIds;
                    if (validatedArgs.removeLabelIds) requestBody.removeLabelIds = validatedArgs.removeLabelIds;

                    const { successes, failures } = await processBatches(
                        messageIds,
                        batchSize,
                        async (batch) => {
                            return await Promise.all(
                                batch.map(async (messageId) => {
                                    await gmail.users.messages.modify({
                                        userId: 'me',
                                        id: messageId,
                                        requestBody: requestBody,
                                    });
                                    return { messageId, success: true };
                                })
                            );
                        }
                    );

                    let resultText = `Batch modify complete: ${successes.length} success, ${failures.length} failed`;
                    if (failures.length > 0) {
                        resultText += `\nFailed: ${failures.map(f => f.item).join(', ')}`;
                    }

                    return { content: [{ type: "text", text: resultText }] };
                }

                case "batch_delete_emails": {
                    const validatedArgs = BatchDeleteEmailsSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);
                    const messageIds = validatedArgs.messageIds;
                    const batchSize = validatedArgs.batchSize || 50;

                    const { successes, failures } = await processBatches(
                        messageIds,
                        batchSize,
                        async (batch) => {
                            return await Promise.all(
                                batch.map(async (messageId) => {
                                    await gmail.users.messages.delete({
                                        userId: 'me',
                                        id: messageId,
                                    });
                                    return { messageId, success: true };
                                })
                            );
                        }
                    );

                    let resultText = `Batch delete complete: ${successes.length} deleted, ${failures.length} failed`;
                    if (failures.length > 0) {
                        resultText += `\nFailed: ${failures.map(f => f.item).join(', ')}`;
                    }

                    return { content: [{ type: "text", text: resultText }] };
                }

                case "create_label": {
                    const validatedArgs = CreateLabelSchema.parse(args);
                    const { gmail, email: accountEmail } = getAccountClient(validatedArgs.account);

                    const result = await createLabel(gmail, validatedArgs.name, {
                        messageListVisibility: validatedArgs.messageListVisibility,
                        labelListVisibility: validatedArgs.labelListVisibility,
                    });

                    return {
                        content: [{
                            type: "text",
                            text: `Label created in ${accountEmail}:\nID: ${result.id}\nName: ${result.name}`,
                        }],
                    };
                }

                case "update_label": {
                    const validatedArgs = UpdateLabelSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const updates: any = {};
                    if (validatedArgs.name) updates.name = validatedArgs.name;
                    if (validatedArgs.messageListVisibility) updates.messageListVisibility = validatedArgs.messageListVisibility;
                    if (validatedArgs.labelListVisibility) updates.labelListVisibility = validatedArgs.labelListVisibility;

                    const result = await updateLabel(gmail, validatedArgs.id, updates);

                    return {
                        content: [{
                            type: "text",
                            text: `Label updated:\nID: ${result.id}\nName: ${result.name}`,
                        }],
                    };
                }

                case "delete_label": {
                    const validatedArgs = DeleteLabelSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const result = await deleteLabel(gmail, validatedArgs.id);

                    return {
                        content: [{ type: "text", text: result.message }],
                    };
                }

                case "get_or_create_label": {
                    const validatedArgs = GetOrCreateLabelSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const result = await getOrCreateLabel(gmail, validatedArgs.name, {
                        messageListVisibility: validatedArgs.messageListVisibility,
                        labelListVisibility: validatedArgs.labelListVisibility,
                    });

                    return {
                        content: [{
                            type: "text",
                            text: `Label: ${result.name} (ID: ${result.id})`,
                        }],
                    };
                }

                case "create_filter": {
                    const validatedArgs = CreateFilterSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const result = await createFilter(gmail, validatedArgs.criteria, validatedArgs.action);

                    return {
                        content: [{
                            type: "text",
                            text: `Filter created with ID: ${result.id}`,
                        }],
                    };
                }

                case "list_filters": {
                    const validatedArgs = ListFiltersSchema.parse(args);
                    const { gmail, email: accountEmail } = getAccountClient(validatedArgs.account);

                    const result = await listFilters(gmail);

                    if (result.filters.length === 0) {
                        return { content: [{ type: "text", text: `No filters in ${accountEmail}` }] };
                    }

                    const filtersText = result.filters.map((filter: any) =>
                        `ID: ${filter.id}\n  Criteria: ${JSON.stringify(filter.criteria)}\n  Action: ${JSON.stringify(filter.action)}`
                    ).join('\n\n');

                    return {
                        content: [{
                            type: "text",
                            text: `Filters in ${accountEmail} (${result.count}):\n\n${filtersText}`,
                        }],
                    };
                }

                case "get_filter": {
                    const validatedArgs = GetFilterSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const result = await getFilter(gmail, validatedArgs.filterId);

                    return {
                        content: [{
                            type: "text",
                            text: `Filter ${result.id}:\nCriteria: ${JSON.stringify(result.criteria)}\nAction: ${JSON.stringify(result.action)}`,
                        }],
                    };
                }

                case "delete_filter": {
                    const validatedArgs = DeleteFilterSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    const result = await deleteFilter(gmail, validatedArgs.filterId);

                    return { content: [{ type: "text", text: result.message }] };
                }

                case "create_filter_from_template": {
                    const validatedArgs = CreateFilterFromTemplateSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);
                    const template = validatedArgs.template;
                    const params = validatedArgs.parameters;

                    let filterConfig;
                    switch (template) {
                        case 'fromSender':
                            if (!params.senderEmail) throw new Error("senderEmail required");
                            filterConfig = filterTemplates.fromSender(params.senderEmail, params.labelIds, params.archive);
                            break;
                        case 'withSubject':
                            if (!params.subjectText) throw new Error("subjectText required");
                            filterConfig = filterTemplates.withSubject(params.subjectText, params.labelIds, params.markAsRead);
                            break;
                        case 'withAttachments':
                            filterConfig = filterTemplates.withAttachments(params.labelIds);
                            break;
                        case 'largeEmails':
                            if (!params.sizeInBytes) throw new Error("sizeInBytes required");
                            filterConfig = filterTemplates.largeEmails(params.sizeInBytes, params.labelIds);
                            break;
                        case 'containingText':
                            if (!params.searchText) throw new Error("searchText required");
                            filterConfig = filterTemplates.containingText(params.searchText, params.labelIds, params.markImportant);
                            break;
                        case 'mailingList':
                            if (!params.listIdentifier) throw new Error("listIdentifier required");
                            filterConfig = filterTemplates.mailingList(params.listIdentifier, params.labelIds, params.archive);
                            break;
                        default:
                            throw new Error(`Unknown template: ${template}`);
                    }

                    const result = await createFilter(gmail, filterConfig.criteria, filterConfig.action);

                    return {
                        content: [{
                            type: "text",
                            text: `Filter created from '${template}' template with ID: ${result.id}`,
                        }],
                    };
                }

                case "download_attachment": {
                    const validatedArgs = DownloadAttachmentSchema.parse(args);
                    const { gmail } = getAccountClient(validatedArgs.account);

                    try {
                        const attachmentResponse = await gmail.users.messages.attachments.get({
                            userId: 'me',
                            messageId: validatedArgs.messageId,
                            id: validatedArgs.attachmentId,
                        });

                        if (!attachmentResponse.data.data) {
                            throw new Error('No attachment data received');
                        }

                        const buffer = Buffer.from(attachmentResponse.data.data, 'base64url');
                        const savePath = validatedArgs.savePath || process.cwd();
                        let filename = validatedArgs.filename;

                        if (!filename) {
                            const messageResponse = await gmail.users.messages.get({
                                userId: 'me',
                                id: validatedArgs.messageId,
                                format: 'full',
                            });

                            const findAttachment = (part: any): string | null => {
                                if (part.body && part.body.attachmentId === validatedArgs.attachmentId) {
                                    return part.filename || `attachment-${validatedArgs.attachmentId}`;
                                }
                                if (part.parts) {
                                    for (const subpart of part.parts) {
                                        const found = findAttachment(subpart);
                                        if (found) return found;
                                    }
                                }
                                return null;
                            };

                            filename = findAttachment(messageResponse.data.payload) || `attachment-${validatedArgs.attachmentId}`;
                        }

                        if (!fs.existsSync(savePath)) {
                            fs.mkdirSync(savePath, { recursive: true });
                        }

                        const fullPath = path.join(savePath, filename);
                        fs.writeFileSync(fullPath, buffer);

                        return {
                            content: [{
                                type: "text",
                                text: `Downloaded: ${filename} (${buffer.length} bytes) to ${fullPath}`,
                            }],
                        };
                    } catch (error: any) {
                        return {
                            content: [{
                                type: "text",
                                text: `Download failed: ${error.message}`,
                            }],
                        };
                    }
                }

                default:
                    throw new Error(`Unknown tool: ${name}`);
            }
        } catch (error: any) {
            return {
                content: [{
                    type: "text",
                    text: `Error: ${error.message}`,
                }],
            };
        }
    });

    const transport = new StdioServerTransport();
    server.connect(transport);
}

main().catch((error) => {
    console.error('Server error:', error);
    process.exit(1);
});
