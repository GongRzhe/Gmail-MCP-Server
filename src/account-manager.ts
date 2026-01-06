/**
 * Account Manager for Gmail MCP Server
 * Provides multi-account credential management
 */

import { OAuth2Client, Credentials } from 'google-auth-library';
import { google, gmail_v1 } from 'googleapis';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Configuration paths
const CONFIG_DIR = path.join(os.homedir(), '.gmail-mcp');
const ACCOUNTS_FILE = path.join(CONFIG_DIR, 'accounts.json');
const ACCOUNTS_DIR = path.join(CONFIG_DIR, 'accounts');
const LEGACY_CREDENTIALS_PATH = path.join(CONFIG_DIR, 'credentials.json');
const OAUTH_PATH = process.env.GMAIL_OAUTH_PATH || path.join(CONFIG_DIR, 'gcp-oauth.keys.json');

// Error classes
export class AccountNotFoundError extends Error {
    constructor(email: string) {
        super(`Account '${email}' not found. Use list_accounts to see available accounts.`);
        this.name = 'AccountNotFoundError';
    }
}

export class NoAccountsConfiguredError extends Error {
    constructor() {
        super('No accounts configured. Run `npm run auth` to add an account.');
        this.name = 'NoAccountsConfiguredError';
    }
}

export class CannotRemoveLastAccountError extends Error {
    constructor() {
        super('Cannot remove the last account. At least one account must remain configured.');
        this.name = 'CannotRemoveLastAccountError';
    }
}

// Type definitions
export interface Account {
    email: string;
    name?: string;
    addedAt: string;
    lastUsed: string;
}

export interface AccountsConfig {
    version: number;
    activeAccount: string | null;
    defaultAccount: string | null;
    accounts: Record<string, Account>;
}

export interface GmailClientWrapper {
    gmail: gmail_v1.Gmail;
    oauth2Client: OAuth2Client;
    email: string;
}

interface OAuthKeys {
    client_id: string;
    client_secret: string;
    redirect_uris?: string[];
}

// Per-account OAuth keys filename
const ACCOUNT_OAUTH_KEYS_FILE = 'oauth-keys.json';

/**
 * Manages multiple Gmail account credentials and OAuth clients
 */
export class AccountManager {
    private config: AccountsConfig;
    private clients: Map<string, GmailClientWrapper>;
    private oauthKeys: OAuthKeys | null = null;

    private constructor(config: AccountsConfig) {
        this.config = config;
        this.clients = new Map();
    }

    /**
     * Initialize the AccountManager, loading config and migrating if needed
     */
    static async initialize(): Promise<AccountManager> {
        // Ensure directories exist
        if (!fs.existsSync(CONFIG_DIR)) {
            fs.mkdirSync(CONFIG_DIR, { recursive: true });
        }
        if (!fs.existsSync(ACCOUNTS_DIR)) {
            fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
        }

        let config: AccountsConfig;

        // Load existing config or create new one
        if (fs.existsSync(ACCOUNTS_FILE)) {
            config = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
        } else {
            config = {
                version: 1,
                activeAccount: null,
                defaultAccount: null,
                accounts: {}
            };
        }

        const manager = new AccountManager(config);

        // Check for legacy credentials to migrate
        await manager.migrateLegacyCredentials();

        // Set active account to default if not set
        if (!manager.config.activeAccount && manager.config.defaultAccount) {
            manager.config.activeAccount = manager.config.defaultAccount;
        }

        return manager;
    }

    /**
     * Get OAuth keys from file (global keys for auth flow or fallback)
     */
    private async getOAuthKeys(): Promise<OAuthKeys> {
        if (this.oauthKeys) {
            return this.oauthKeys;
        }

        if (!fs.existsSync(OAUTH_PATH)) {
            throw new Error(`OAuth keys file not found at ${OAUTH_PATH}`);
        }

        const keysContent = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
        this.oauthKeys = keysContent.installed || keysContent.web;

        if (!this.oauthKeys) {
            throw new Error('Invalid OAuth keys file format');
        }

        return this.oauthKeys;
    }

    /**
     * Get OAuth keys for a specific account
     * Priority: per-account oauth-keys.json > global gcp-oauth.keys.json
     */
    private async getOAuthKeysForAccount(email: string): Promise<OAuthKeys> {
        const accountDir = path.join(ACCOUNTS_DIR, email);
        const perAccountOAuthPath = path.join(accountDir, ACCOUNT_OAUTH_KEYS_FILE);

        // Check for per-account OAuth keys first
        if (fs.existsSync(perAccountOAuthPath)) {
            const keysContent = JSON.parse(fs.readFileSync(perAccountOAuthPath, 'utf8'));
            const keys = keysContent.installed || keysContent.web;

            if (!keys) {
                throw new Error(`Invalid OAuth keys file format for account ${email}`);
            }

            return keys;
        }

        // Fall back to global OAuth keys
        return this.getOAuthKeys();
    }

    /**
     * Save OAuth keys to a specific account's directory
     */
    async saveOAuthKeysForAccount(email: string, oauthKeysPath: string): Promise<void> {
        const accountDir = path.join(ACCOUNTS_DIR, email);
        const destPath = path.join(accountDir, ACCOUNT_OAUTH_KEYS_FILE);

        // Ensure account directory exists
        if (!fs.existsSync(accountDir)) {
            fs.mkdirSync(accountDir, { recursive: true });
        }

        // Copy the OAuth keys file
        fs.copyFileSync(oauthKeysPath, destPath);
    }

    /**
     * Migrate legacy single-account credentials to multi-account structure
     */
    private async migrateLegacyCredentials(): Promise<void> {
        // Skip if already have accounts or no legacy file
        if (Object.keys(this.config.accounts).length > 0) {
            return;
        }

        if (!fs.existsSync(LEGACY_CREDENTIALS_PATH)) {
            return;
        }

        console.log('Migrating legacy credentials to multi-account format...');

        try {
            const tokens = JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_PATH, 'utf8'));
            const keys = await this.getOAuthKeys();

            // Create temporary client to get email
            const tempClient = new OAuth2Client(
                keys.client_id,
                keys.client_secret,
                'http://localhost:3000/oauth2callback'
            );
            tempClient.setCredentials(tokens);

            const gmail = google.gmail({ version: 'v1', auth: tempClient });
            const profile = await gmail.users.getProfile({ userId: 'me' });
            const email = profile.data.emailAddress;

            if (!email) {
                console.error('Could not determine email from legacy credentials');
                return;
            }

            // Register the account
            await this.registerAccount(email, tokens);

            // Set as default
            this.config.defaultAccount = email;
            this.config.activeAccount = email;
            await this.saveConfig();

            // Rename legacy file
            fs.renameSync(LEGACY_CREDENTIALS_PATH, `${LEGACY_CREDENTIALS_PATH}.migrated`);
            console.log(`Migrated account: ${email}`);
        } catch (error) {
            console.error('Failed to migrate legacy credentials:', error);
            // Don't fail initialization, just skip migration
        }
    }

    /**
     * List all configured accounts
     */
    listAccounts(): Array<Account & { isActive: boolean; isDefault: boolean }> {
        return Object.values(this.config.accounts).map(account => ({
            ...account,
            isActive: account.email === this.config.activeAccount,
            isDefault: account.email === this.config.defaultAccount
        }));
    }

    /**
     * Get the currently active account email
     */
    getActiveAccount(): string | null {
        return this.config.activeAccount;
    }

    /**
     * Get the default account email
     */
    getDefaultAccount(): string | null {
        return this.config.defaultAccount;
    }

    /**
     * Switch to a different account
     */
    async switchAccount(email: string): Promise<GmailClientWrapper> {
        if (!this.config.accounts[email]) {
            throw new AccountNotFoundError(email);
        }

        this.config.activeAccount = email;
        this.config.accounts[email].lastUsed = new Date().toISOString();
        await this.saveConfig();

        return this.getClient();
    }

    /**
     * Get Gmail client for the active account
     */
    async getClient(): Promise<GmailClientWrapper> {
        // Check for single-account mode via environment variable
        if (process.env.GMAIL_CREDENTIALS_PATH) {
            return this.getSingleAccountClient();
        }

        const email = this.config.activeAccount || this.config.defaultAccount;

        if (!email) {
            throw new NoAccountsConfiguredError();
        }

        if (!this.config.accounts[email]) {
            throw new AccountNotFoundError(email);
        }

        // Return cached client if available
        if (this.clients.has(email)) {
            const client = this.clients.get(email)!;
            // Update last used
            this.config.accounts[email].lastUsed = new Date().toISOString();
            return client;
        }

        // Load and cache client
        const client = await this.loadAccountClient(email);
        this.clients.set(email, client);

        // Update last used
        this.config.accounts[email].lastUsed = new Date().toISOString();
        await this.saveConfig();

        return client;
    }

    /**
     * Get client for single-account mode (backward compatibility)
     */
    private async getSingleAccountClient(): Promise<GmailClientWrapper> {
        const credPath = process.env.GMAIL_CREDENTIALS_PATH!;

        if (this.clients.has('__single__')) {
            return this.clients.get('__single__')!;
        }

        const keys = await this.getOAuthKeys();
        const oauth2Client = new OAuth2Client(
            keys.client_id,
            keys.client_secret,
            'http://localhost:3000/oauth2callback'
        );

        const tokens = JSON.parse(fs.readFileSync(credPath, 'utf8'));
        oauth2Client.setCredentials(tokens);

        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

        const client: GmailClientWrapper = {
            gmail,
            oauth2Client,
            email: 'single-account-mode'
        };

        this.clients.set('__single__', client);
        return client;
    }

    /**
     * Load OAuth client for a specific account
     * Uses per-account OAuth keys if available, otherwise falls back to global keys
     */
    private async loadAccountClient(email: string): Promise<GmailClientWrapper> {
        const accountDir = path.join(ACCOUNTS_DIR, email);
        const credPath = path.join(accountDir, 'credentials.json');

        if (!fs.existsSync(credPath)) {
            throw new Error(`Credentials file not found for ${email}`);
        }

        // Use per-account OAuth keys if available, fallback to global
        const keys = await this.getOAuthKeysForAccount(email);
        const oauth2Client = new OAuth2Client(
            keys.client_id,
            keys.client_secret,
            'http://localhost:3000/oauth2callback'
        );

        const tokens = JSON.parse(fs.readFileSync(credPath, 'utf8'));
        oauth2Client.setCredentials(tokens);

        // Set up token refresh handler
        oauth2Client.on('tokens', (newTokens) => {
            const existingTokens = JSON.parse(fs.readFileSync(credPath, 'utf8'));
            const updatedTokens = { ...existingTokens, ...newTokens };
            fs.writeFileSync(credPath, JSON.stringify(updatedTokens, null, 2));
        });

        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

        return { gmail, oauth2Client, email };
    }

    /**
     * Register a new account (called after OAuth completion)
     */
    async registerAccount(email: string, credentials: Credentials, name?: string): Promise<Account> {
        // Create account directory
        const accountDir = path.join(ACCOUNTS_DIR, email);
        if (!fs.existsSync(accountDir)) {
            fs.mkdirSync(accountDir, { recursive: true });
        }

        // Save credentials
        const credPath = path.join(accountDir, 'credentials.json');
        fs.writeFileSync(credPath, JSON.stringify(credentials, null, 2));

        // Add to config
        const now = new Date().toISOString();
        const account: Account = {
            email,
            name,
            addedAt: now,
            lastUsed: now
        };

        this.config.accounts[email] = account;

        // Set as default if first account
        if (!this.config.defaultAccount) {
            this.config.defaultAccount = email;
        }

        // Set as active if no active account
        if (!this.config.activeAccount) {
            this.config.activeAccount = email;
        }

        await this.saveConfig();

        // Clear cached client if exists (force reload with new credentials)
        this.clients.delete(email);

        return account;
    }

    /**
     * Remove an account
     */
    async removeAccount(email: string): Promise<void> {
        if (!this.config.accounts[email]) {
            throw new AccountNotFoundError(email);
        }

        // Check if this is the last account
        if (Object.keys(this.config.accounts).length === 1) {
            throw new CannotRemoveLastAccountError();
        }

        // Remove from config
        delete this.config.accounts[email];

        // Update active/default if needed
        if (this.config.activeAccount === email) {
            this.config.activeAccount = this.config.defaultAccount !== email
                ? this.config.defaultAccount
                : Object.keys(this.config.accounts)[0] || null;
        }

        if (this.config.defaultAccount === email) {
            this.config.defaultAccount = Object.keys(this.config.accounts)[0] || null;
        }

        await this.saveConfig();

        // Remove cached client
        this.clients.delete(email);

        // Remove credentials directory
        const accountDir = path.join(ACCOUNTS_DIR, email);
        if (fs.existsSync(accountDir)) {
            fs.rmSync(accountDir, { recursive: true });
        }
    }

    /**
     * Set the default account
     */
    async setDefaultAccount(email: string): Promise<void> {
        if (!this.config.accounts[email]) {
            throw new AccountNotFoundError(email);
        }

        this.config.defaultAccount = email;
        await this.saveConfig();
    }

    /**
     * Update account name
     */
    async updateAccountName(email: string, name: string): Promise<void> {
        if (!this.config.accounts[email]) {
            throw new AccountNotFoundError(email);
        }

        this.config.accounts[email].name = name;
        await this.saveConfig();
    }

    /**
     * Get a fresh OAuth2Client for authentication flow
     */
    async getAuthClient(callbackUrl?: string): Promise<OAuth2Client> {
        const keys = await this.getOAuthKeys();
        return new OAuth2Client(
            keys.client_id,
            keys.client_secret,
            callbackUrl || 'http://localhost:3000/oauth2callback'
        );
    }

    /**
     * Check if any accounts are configured
     */
    hasAccounts(): boolean {
        return Object.keys(this.config.accounts).length > 0;
    }

    /**
     * Get account count
     */
    getAccountCount(): number {
        return Object.keys(this.config.accounts).length;
    }

    /**
     * Save config to disk
     */
    private async saveConfig(): Promise<void> {
        fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(this.config, null, 2));
    }
}

// Export config paths for use in index.ts
export { CONFIG_DIR, OAUTH_PATH, ACCOUNTS_DIR };
