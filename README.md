# Slime

A Chrome extension that fills form/input fields with custom rules and dynamic values. Perfect for testing, development, or repetitive form filling.

## Features

- **Rule-based filling** — Create rules that match specific URLs and fill multiple fields at once
- **Flexible field matching** — Match input fields by ID, Name, or Query Selector (with regex support)
- **Dynamic templates** — Use placeholders for auto-incrementing numbers, random strings, dates, and more
- **Smart content generation** — Generate realistic titles and descriptions for textareas
- **Image fill support** — Store images and auto-fill file inputs with them
- **Post-actions** — Chain actions (click, focus, key press, wait) after filling fields or completing rules
- **Field-level post-actions** — Add post-actions to individual fields (e.g., press Tab after filling email)
- **Close tab on success** — Optionally close the originating tab after the full rule finishes without errors
- **Floating Action Button (FAB)** — Quick-access button on pages with configurable position and keyboard shortcut
- **Default rules** — Set a default rule per URL pattern for one-click filling via FAB
- **Multiple rules** — Create different fill profiles (e.g., Admin, User, Tester) and switch between them
- **Collections** — Organize rules into collections (folders) for better management
- **URL patterns** — Rules can be scoped to specific sites or apply globally (supports glob and regex patterns)
- **Rule management** — Archive, restore, import/export, duplicate, and reorder rules via drag-and-drop
- **Field management** — Duplicate and reorder field mappings via drag-and-drop
- **AI agents (MCP)** — Let Claude Code, Codex, Cursor, or another MCP client create and manage rules

## Installation

### Download (Recommended)

1. **Download the latest release**
   
   [**Download slime-v3.0.0.zip**](https://github.com/prateekkumaroriginal/slime/releases/download/v3.0.0/slime.zip)

2. **Extract the zip** to a folder on your computer

3. **Load in Chrome**
   - Open Chrome and navigate to `chrome://extensions/`
   - Enable **Developer mode** (toggle in top-right corner)
   - Click **Load unpacked**
   - Select the extracted folder
   - The Slime extension should now appear in your toolbar

### Build from Source

<details>
<summary>Click to expand</summary>

#### Prerequisites

- Node.js (v18+)
- pnpm (or npm/yarn)

#### Steps

1. **Clone the repository**
   ```bash
   git clone https://github.com/prateekkumaroriginal/slime.git
   cd slime
   ```

2. **Install dependencies**
   ```bash
   pnpm install
   ```

3. **Build the extension**
   ```bash
   pnpm build
   ```
   This creates a `dist/` folder with the built extension.

4. **Load in Chrome** (same steps as above, select the `dist/` folder)

</details>

## Usage

1. **Click the Slime icon** in the toolbar to open the popup
2. **Click "Manage Rules"** to open the options page
3. **Create a new rule:**
   - Give it a name (e.g., "Test User")
   - Set a URL pattern (`*` for all sites, or `*://example.com/*` for specific sites)
   - Add field mappings with selectors and values
4. **Fill forms:** Navigate to a matching page, click the extension, and select your rule

### URL Patterns

Rules can be scoped to specific sites using URL patterns:

| Pattern | Description |
|---------|-------------|
| `*` | Match all URLs |
| `*://example.com/*` | Match any protocol on example.com |
| `https://example.com/login` | Match exact URL |
| `/^https:\/\/.*\.example\.com/` | Regex pattern (wrap in `/`) |

### Example Rule

Create a rule to fill a signup form:

| Match By | Selector | Value Type | Value |
|----------|----------|------------|-------|
| Name | `email` | Template | `user_{{inc}}@test.com` |
| Name | `username` | Template | `testuser{{random:4}}` |
| Name | `password` | Static | `Test@123` |
| ID | `country` | Template | `{{pick:US,UK,CA,AU}}` |
| Name | `bio` | Description | (min: 50, max: 200) |

## Value Types

### Static
Plain text value, used as-is.

### Template
Dynamic content using placeholders:

| Syntax | Description | Example Output |
|--------|-------------|----------------|
| `{{inc}}` | Auto-incrementing number | 1, 2, 3... |
| `{{inc:100}}` | Increment starting from value | 100, 101, 102... |
| `{{random:5}}` | Random alphanumeric string of length | xK9pL |
| `{{pick:a,b,c}}` | Random pick from comma-separated list | b |
| `{{date:YYYY-MM-DD}}` | Current date/time formatted | 2025-01-07 |
| `{{regex:[[A-Z]{2}\d{3}]}}` | Generate string from regex pattern | AB123 |

#### Date Format Tokens

| Token | Description | Example |
|-------|-------------|---------|
| `YYYY` | 4-digit year | 2025 |
| `YY` | 2-digit year | 25 |
| `MM` | Month (zero-padded) | 01-12 |
| `M` | Month (no padding) | 1-12 |
| `DD` | Day (zero-padded) | 01-31 |
| `D` | Day (no padding) | 1-31 |
| `HH` | Hour 24h (zero-padded) | 00-23 |
| `H` | Hour 24h (no padding) | 0-23 |
| `mm` | Minutes (zero-padded) | 00-59 |
| `m` | Minutes (no padding) | 0-59 |
| `ss` | Seconds (zero-padded) | 00-59 |
| `s` | Seconds (no padding) | 0-59 |

### Title
Generates meaningful English phrases. Perfect for form titles, subject lines, and headings.

- Optional min/max character limits
- Example: *"Streamlined hybrid framework"*, *"Innovative zero-defect paradigm"*

### Description
Generates Lorem Ipsum paragraphs. Perfect for textareas, bio fields, comments, and descriptions.

- Optional min/max character limits
- Example: *"Voluptatem accusantium doloremque laudantium totam rem aperiam eaque ipsa quae ab illo inventore veritatis."*

### Image
Fill file input fields with stored images. Perfect for avatar uploads, document submissions, and image forms.

- Store images in the extension's Image Storage (accessible from options page)
- Select a stored image to use when the field is filled
- Supports common formats: PNG, JPEG, GIF, WebP
- Configurable storage limit (default: 10MB)

## Collections

Organize your rules into collections (folders) for better management.

- **Create collections** — Click "New Collection" in the sidebar
- **Move rules** — Drag rules to collections or use the context menu
- **Export collections** — Export all rules in a collection at once
- **Delete collections** — Deleting a collection also deletes its rules

Built-in collections:
- **All Rules** — View all active rules across all collections
- **Default** — Rules without a specific collection

## Post-Actions

Chain actions to execute after a field fills or after all fields in a rule complete. Useful for triggering form submissions, navigating to next fields, or waiting for async operations.

Post-actions can be added at two levels:
- **Field-level** — Execute after a specific field is filled (e.g., press Tab to move to next field)
- **Rule-level** — Execute after all fields and repeat groups complete (e.g., click Submit button)

| Action | Description | Parameters |
|--------|-------------|------------|
| Click | Click an element | CSS selector |
| Focus | Focus an element | CSS selector |
| Press Key | Simulate key press | Key name (Enter, Tab, Escape, etc.) |
| Wait | Delay before next action | Duration in milliseconds |

**Example:** After filling a search field, press Enter to submit, then wait 500ms for results.

Post-actions support drag-and-drop reordering.

### Close Tab on Success

Enable **Close tab after successful completion** in a rule's PostActions card to close the tab where that rule ran. Slime fills normal fields and runs their actions, saves generated increments, fills repeat groups, runs rule-level post-actions, and then closes the tab only if no errors occurred. Failed runs stay open for inspection.

Closing is terminal. Add a rule-level **Wait** as the final post-action if the page needs time after a click or submission. When closing is enabled, Slime hands trailing waits to the service worker so they continue even if submission navigates to a new page. Do not use Press Key with Ctrl+W: synthetic key events cannot invoke Chrome's trusted close-tab shortcut, so Slime uses the Chrome Tabs API for this setting.

## Floating Action Button (FAB)

A draggable button that appears on web pages for quick form filling.

- **Enable/disable** from the options page under "Action Button"
- **Drag to reposition** anywhere on the screen
- **Keyboard shortcut** — Default: `Ctrl+Q` (configurable)
- **Set default rules** — Assign a default rule per URL pattern for one-click filling

## Connect an AI Agent (MCP)

Let an AI agent, such as Claude Code, Codex, or Cursor, create and edit rules for you through the Model Context Protocol. Any MCP client that supports Streamable HTTP servers works.

1. On the options page, click **Agents** and turn on **MCP Server**.
2. Click **Copy Prompt and Download Setup File** and paste the prompt into your agent. It runs the setup file and adds Slime to its own configuration. Keep the Agents page open until it finishes.

To set it up yourself instead:

1. Click **Download Setup File** and run it in a terminal. It needs [Node.js](https://nodejs.org) 20 or newer.
   ```bash
   node ~/Downloads/slime-mcp-setup.mjs
   ```
   On Windows, run `node "$HOME\Downloads\slime-mcp-setup.mjs"` in PowerShell.
2. Wait for the status to change to **Running at** `http://127.0.0.1:47822/mcp`.
3. Choose your agent and use the configuration shown. It includes the access token.

The setup file registers a small helper with the Chrome, Chromium, Edge, Brave, and Vivaldi profiles it finds, because Chrome only starts programs registered with it. For a browser started with `--user-data-dir`, add `--browser-dir <that folder>`. Download and run the file again after updating Slime. To remove the helper, run it with `--uninstall` and the same `--browser-dir` options.

Agents can list, read, create, update, archive, and delete rules, manage collections, and set default rules. They can see the names of stored images but not add images. They don't run rules; you still do that from the popup or the action button. Deleting a collection that contains rules is refused until the agent repeats the call with the IDs of the rules you agreed to delete.

**Agents can read every value in your rules, including passwords.** The server runs only while Chrome is open and MCP is on. It listens only on `127.0.0.1`, requires the access token, and rejects requests from web pages. **Regenerate Token** disconnects agents that use the old token.

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` (`Command+Enter` on Mac) | Save rule |
| `Escape` | Cancel / Close sidebar |
| `Ctrl+I` (`Command+I` on Mac) | Toggle syntax help |
| `Ctrl+Q` | Trigger FAB (fill with default rule) — configurable |

## Development

```bash
# Start dev server (for UI development)
pnpm dev

# Build for production
pnpm build

# Lint code
pnpm lint

# Run tests (Node.js 24 or newer)
pnpm test
```

After making changes, run `pnpm build` and reload the extension in Chrome (`chrome://extensions/` → click the refresh icon on Slime).

## Tech Stack

- React 19
- TypeScript
- Vite
- Tailwind CSS
- Chrome Extension Manifest V3
