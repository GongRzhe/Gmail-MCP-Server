/**
 * Unit tests for email content extraction and placeholder detection logic
 *
 * These tests verify the fix for the HTML email content bug where the
 * read_email tool was returning placeholder text instead of actual HTML content.
 */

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

interface EmailContent {
    text: string;
    html: string;
}

// Copy of the extractEmailContent function from index.ts for testing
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

// Placeholder detection logic (same as in the fix)
function isPlaceholderText(text: string, html: string): boolean {
    return !!(text && (
        text.toLowerCase().includes('see html version') ||
        text.toLowerCase().includes('html-only') ||
        text.toLowerCase().includes('view this email in your browser') ||
        (html && text.trim().length > 0 && text.length < html.length * 0.3)
    ));
}

// Helper to select body content (same as in the fix)
function selectBodyContent(text: string, html: string): { body: string; isHtml: boolean } {
    const isPlaceholder = isPlaceholderText(text, html);
    const body = (!text || isPlaceholder) ? (html || '') : text;
    const isHtml = (!text || isPlaceholder) && !!html;
    return { body, isHtml };
}

// Test utilities
function assert(condition: boolean, message: string): void {
    if (!condition) {
        throw new Error(`FAILED: ${message}`);
    }
    console.log(`PASSED: ${message}`);
}

function runTests(): void {
    console.log('\n=== Email Content Extraction Tests ===\n');

    // Test 1: Email with only plain text should return text
    {
        const text = 'Hello, this is a plain text email.';
        const html = '';
        const result = selectBodyContent(text, html);
        assert(result.body === text, 'Email with only plain text returns text content');
        assert(!result.isHtml, 'Email with only plain text is not marked as HTML');
    }

    // Test 2: Email with only HTML should return HTML
    {
        const text = '';
        const html = '<html><body><h1>Hello</h1><p>This is an HTML email.</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Email with only HTML returns HTML content');
        assert(result.isHtml, 'Email with only HTML is marked as HTML');
    }

    // Test 3: Multipart email where text is "See HTML version" placeholder
    {
        const text = 'See HTML version for full formatting.';
        const html = '<html><body><h1>Important Notice</h1><p>This is the actual email content with <strong>formatting</strong>.</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Email with "See HTML version" placeholder returns HTML content');
        assert(result.isHtml, 'Email with placeholder is marked as HTML');
    }

    // Test 4: Multipart email where text is "View this email in your browser" placeholder
    {
        const text = 'View this email in your browser for the best experience.';
        const html = '<html><body><div style="background:blue;"><h1>Newsletter</h1><p>Rich content here!</p></div></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Email with "View in browser" placeholder returns HTML content');
        assert(result.isHtml, 'Email with "View in browser" placeholder is marked as HTML');
    }

    // Test 5: Multipart email where text is "HTML-only" placeholder
    {
        const text = 'This message is HTML-only. Please use an HTML-capable email client.';
        const html = '<html><body><p>The actual email content.</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Email with "HTML-only" placeholder returns HTML content');
        assert(result.isHtml, 'Email with "HTML-only" placeholder is marked as HTML');
    }

    // Test 6: Multipart email where text is much shorter than HTML (heuristic)
    {
        const text = 'Brief summary.';
        const html = '<html><body><h1>Full Email</h1><p>This is a much longer email with lots of content that would make the plain text version seem like just a summary or placeholder.</p><p>More paragraphs here with additional information.</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Email with very short text relative to HTML returns HTML content');
        assert(result.isHtml, 'Email with short text is marked as HTML');
    }

    // Test 7: Multipart email where text is meaningful (not a placeholder)
    {
        const text = 'Hello John,\n\nThank you for your inquiry. I wanted to follow up on our conversation yesterday. Please let me know if you have any questions.\n\nBest regards,\nJane';
        const html = '<html><body><p>Hello John,</p><p>Thank you for your inquiry. I wanted to follow up on our conversation yesterday. Please let me know if you have any questions.</p><p>Best regards,<br>Jane</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === text, 'Email with meaningful plain text returns text content');
        assert(!result.isHtml, 'Email with meaningful plain text is not marked as HTML');
    }

    // Test 8: Empty email (no content)
    {
        const text = '';
        const html = '';
        const result = selectBodyContent(text, html);
        assert(result.body === '', 'Empty email returns empty string');
        assert(!result.isHtml, 'Empty email is not marked as HTML');
    }

    // Test 9: Case insensitive placeholder detection
    {
        const text = 'SEE HTML VERSION for full formatting';
        const html = '<html><body><p>Content</p></body></html>';
        const result = selectBodyContent(text, html);
        assert(result.body === html, 'Placeholder detection is case insensitive');
    }

    // Test 10: extractEmailContent function parses multipart correctly
    {
        const messagePart: GmailMessagePart = {
            mimeType: 'multipart/alternative',
            parts: [
                {
                    mimeType: 'text/plain',
                    body: {
                        data: Buffer.from('Plain text content').toString('base64')
                    }
                },
                {
                    mimeType: 'text/html',
                    body: {
                        data: Buffer.from('<html><body>HTML content</body></html>').toString('base64')
                    }
                }
            ]
        };
        const { text, html } = extractEmailContent(messagePart);
        assert(text === 'Plain text content', 'extractEmailContent extracts plain text from multipart');
        assert(html === '<html><body>HTML content</body></html>', 'extractEmailContent extracts HTML from multipart');
    }

    console.log('\n=== All tests passed! ===\n');
}

// Run tests
runTests();
