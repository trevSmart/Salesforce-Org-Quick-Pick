import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// Logging utility function
function log(message: string) {
  console.log('[SF Org Quick Pick]', message);
  const outputChannel = (global as any).sfOrgOutputChannel as vscode.OutputChannel;
  if (outputChannel) {
    outputChannel.appendLine(`[SF Org Quick Pick] ${message}`);
  }
}

// Ensures the login-shell PATH is resolved at most once per session.
let shellPathApplied = false;

/**
 * Resolve the user's real PATH from their login shell and merge it into
 * process.env.PATH, so `exec('sf ...')` can locate the Salesforce CLI.
 *
 * Why this is needed: GUI-launched hosts (notably Cursor started from the
 * Dock/Finder on macOS) give the extension host only the minimal launchd PATH,
 * without /usr/local/bin, /opt/homebrew/bin, or version-manager shims. As a
 * result `sf` resolves to "command not found" even though it works fine in a
 * terminal. A login + interactive shell sources the user's profile
 * (path_helper, .zprofile, .zshrc) and reports the PATH the user actually has —
 * which is what VS Code does internally. Best-effort and idempotent: a no-op on
 * Windows and after the first call, and on any failure the existing PATH is
 * left untouched.
 */
async function ensureShellPath(): Promise<void> {
  if (shellPathApplied || process.platform === 'win32') {
    return;
  }
  shellPathApplied = true;

  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  const START = '__SFQP_PATH_START__';
  const END = '__SFQP_PATH_END__';

  try {
    // -i interactive, -l login, -c command: sources the profile/rc files where
    // PATH is defined, then prints it wrapped in markers so noisy rc output
    // cannot corrupt the value we read back.
    const script = `printf '%s%s%s' '${START}' "$PATH" '${END}'`;
    const { stdout } = await execFileAsync(shell, ['-ilc', script], {
      timeout: 5000,
      cwd: process.env.HOME || undefined,
      env: process.env,
    });

    const match = stdout.match(new RegExp(`${START}([\\s\\S]*?)${END}`));
    const shellPath = match && match[1] ? match[1].trim() : '';
    if (!shellPath) {
      log('Login shell did not report a PATH; keeping existing PATH');
      return;
    }

    // Shell PATH is authoritative; keep current entries too, deduped, order preserved.
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const segment of [...shellPath.split(':'), ...(process.env.PATH || '').split(':')]) {
      if (segment && !seen.has(segment)) {
        seen.add(segment);
        merged.push(segment);
      }
    }

    const mergedPath = merged.join(':');
    if (mergedPath !== process.env.PATH) {
      process.env.PATH = mergedPath;
      log(`PATH augmented from login shell (${shell})`);
    }
  } catch (error: any) {
    log(`Login-shell PATH resolution failed (${error && error.message}); keeping existing PATH`);
  }
}

/**
 * Manages the main status bar items for the extension
 */
class MainStatusBarManager {
  private context: vscode.ExtensionContext;
  private statusBarItem: vscode.StatusBarItem;
  private openOrgItem: vscode.StatusBarItem;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.statusBarItem = this.createStatusBarItem(30.97);
    this.openOrgItem = this.createStatusBarItem(30.98);
    
    this.statusBarItem.command = 'salesforce-org-quick-pick.switchOrg';
    this.openOrgItem.command = 'salesforce-org-quick-pick.openCurrentOrg';
    this.openOrgItem.tooltip = 'Open default org in browser';
  }

  private createStatusBarItem(priority: number): vscode.StatusBarItem {
    const alignment = getStatusBarAlignment();
    return vscode.window.createStatusBarItem(alignment, priority);
  }

  recreateItems() {
    this.statusBarItem.hide();
    this.statusBarItem.dispose();
    this.openOrgItem.hide();
    this.openOrgItem.dispose();

    this.statusBarItem = this.createStatusBarItem(30.97);
    this.openOrgItem = this.createStatusBarItem(30.98);
    
    this.statusBarItem.command = 'salesforce-org-quick-pick.switchOrg';
    this.openOrgItem.command = 'salesforce-org-quick-pick.openCurrentOrg';
    this.openOrgItem.tooltip = 'Open default org in browser';
  }

  getStatusBarItem(): vscode.StatusBarItem {
    return this.statusBarItem;
  }

  getOpenOrgItem(): vscode.StatusBarItem {
    return this.openOrgItem;
  }

  dispose() {
    this.statusBarItem.hide();
    this.statusBarItem.dispose();
    this.openOrgItem.hide();
    this.openOrgItem.dispose();
  }
}

/**
 * Manages dedicated status bar items for quick org access
 */
class DedicatedStatusBarManager {
  private context: vscode.ExtensionContext;
  private dedicatedItems: Map<string, vscode.StatusBarItem> = new Map();
  private dedicatedUsernames: Map<string, string> = new Map();
  private itemOrders: Map<string, number> = new Map(); // Store order for each item
  // Aliases the user pinned as dedicated items. Source of truth for persistence:
  // an alias stays here even while it is missing from alias.json, so a transient
  // absence never deletes the user's choice.
  private persistedAliases: string[] = [];
  private nextPriority = 40; // Start before main picker (dedicated items first)

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * Creates a status bar item with proper alignment based on configuration
   */
  private createStatusBarItem(priority: number): vscode.StatusBarItem {
    const alignment = getStatusBarAlignment();
    return vscode.window.createStatusBarItem(alignment, priority);
  }

  /**
   * Updates icons of dedicated items based on current default org
   */
  updateIcons(currentDefaultOrg: string | null, aliasMap: Map<string, string>) {
    const mode = getHighlightMode();
    const hasAnyVisible = this.hasAnyVisibleDedicatedItem();
    const shouldHighlightDedicated =
      mode === 'always' || (mode === 'whenDedicatedVisible' && hasAnyVisible);

    this.dedicatedItems.forEach((item, alias) => {
      const username = aliasMap.get(alias) || this.dedicatedUsernames.get(alias);
      const isCurrentOrg = currentDefaultOrg !== null && username === currentDefaultOrg;

      if (isCurrentOrg && shouldHighlightDedicated) {
        item.text = `$(plug) ${getAliasDisplayLabel(alias)}`;
        item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      } else {
        item.text = getAliasDisplayLabel(alias);
        item.backgroundColor = undefined;
      }
    });
  }

  /**
   * Loads persisted dedicated orgs and creates their status bar items
   */
  loadPersistedOrgs(aliasMap: Map<string, string>, readSucceeded: boolean) {
    this.persistedAliases = [...this.context.globalState.get<string[]>('salesforceOrgQuickPick.dedicatedOrgs', [])];
    this.syncWithAliasMap(aliasMap, readSucceeded);
  }

  /**
   * Reconciles the dedicated items with the current alias.json contents:
   * creates items for pinned aliases that became available, refreshes the
   * username of re-authorized aliases and drops items whose alias no longer
   * exists. Pinned aliases are never removed from persistence here.
   * @param aliasMap Current alias-to-username map
   * @param readSucceeded Whether alias.json was read successfully. On a failed
   *   read (e.g. caught mid-write) the map is not trustworthy, so existing items
   *   are kept instead of being wiped transiently.
   */
  syncWithAliasMap(aliasMap: Map<string, string>, readSucceeded: boolean) {
    if (readSucceeded) {
      Array.from(this.dedicatedItems.keys()).forEach(alias => {
        if (!aliasMap.has(alias)) {
          this.disposeItem(alias);
        }
      });
    }

    this.persistedAliases.forEach(alias => {
      const username = aliasMap.get(alias);
      if (!username) {
        return;
      }
      const item = this.dedicatedItems.get(alias);
      if (!item) {
        this.createItem(alias, username);
      } else if (this.dedicatedUsernames.get(alias) !== username) {
        this.dedicatedUsernames.set(alias, username);
        this.applyItemDetails(item, alias, username);
      }
    });
  }

  /**
   * Adds a dedicated status bar item for quick org access
   */
  addDedicatedItem(alias: string, username: string) {
    if (this.dedicatedItems.has(alias)) {
      return; // Already exists
    }

    if (!this.persistedAliases.includes(alias)) {
      this.persistedAliases.push(alias);
      this.persistDedicatedOrgs();
    }
    this.createItem(alias, username);
  }

  /**
   * Removes a dedicated status bar item
   */
  removeDedicatedItem(alias: string) {
    this.disposeItem(alias);
    this.persistedAliases = this.persistedAliases.filter(a => a !== alias);
    this.persistDedicatedOrgs();
  }

  /**
   * Creates and shows (subject to filters) the status bar item for an alias.
   * Does not touch persistence.
   */
  private createItem(alias: string, username: string) {
    const filters = getNormalizedOrgFilters();
    const order = filters.findIndex(f => simpleGlobMatch(alias, f));

    // Calculate priority based on order (higher order = higher priority)
    // If not found in filters (-1), use a low priority (high number)
    const priority = order === -1 ? 30.99 : 30 + (order * 0.01);

    const item = this.createStatusBarItem(priority);
    item.text = getAliasDisplayLabel(alias);
    this.applyItemDetails(item, alias, username);

    this.dedicatedItems.set(alias, item);
    this.dedicatedUsernames.set(alias, username);
    this.itemOrders.set(alias, order);

    // Update visibility based on filters (will show/hide accordingly)
    this.updateVisibilityForItem(alias);
  }

  /**
   * Sets the tooltip and click command of a dedicated item
   */
  private applyItemDetails(item: vscode.StatusBarItem, alias: string, username: string) {
    item.tooltip = `Switch to ${alias} (${username})`;
    item.command = {
      command: 'salesforce-org-quick-pick.openDedicatedOrg',
      arguments: [alias, username],
      title: `Switch to ${alias} org`
    };
  }

  /**
   * Hides and disposes the status bar item of an alias. Does not touch persistence.
   */
  private disposeItem(alias: string) {
    const item = this.dedicatedItems.get(alias);
    if (item) {
      item.hide();
      item.dispose();
    }
    this.dedicatedItems.delete(alias);
    this.dedicatedUsernames.delete(alias);
    this.itemOrders.delete(alias);
  }

  /**
   * Toggles dedicated item for an org (add if not exists, remove if exists)
   */
  toggleDedicatedItem(alias: string, username: string) {
    if (this.dedicatedItems.has(alias)) {
      this.removeDedicatedItem(alias);
    } else {
      this.addDedicatedItem(alias, username);
    }
  }

  /**
   * Checks if an org has a dedicated item
   */
  hasDedicatedItem(alias: string): boolean {
    return this.dedicatedItems.has(alias);
  }

  /**
   * Checks if an org has a visible dedicated item (exists and passes filter)
   */
  hasVisibleDedicatedItem(alias: string): boolean {
    if (!this.dedicatedItems.has(alias)) {
      return false;
    }

    const filters = getNormalizedOrgFilters();
    // If no filters, item is visible if it exists
    if (filters.length === 0) {
      return true;
    }

    // Check if alias passes any filter
    return filters.some(filter => simpleGlobMatch(alias, filter));
  }

  /**
   * Checks if the current org has a visible dedicated item by alias or username.
   */
  hasVisibleDedicatedItemForOrg(orgIdentifier: string, aliasMap: Map<string, string>): boolean {
    if (!orgIdentifier) {
      return false;
    }

    // Direct alias match
    if (this.hasVisibleDedicatedItem(orgIdentifier)) {
      return true;
    }

    // Username match against any visible dedicated item
    return Array.from(this.dedicatedItems.keys()).some(alias => {
      if (!this.hasVisibleDedicatedItem(alias)) {
        return false;
      }
      const username = this.dedicatedUsernames.get(alias) || aliasMap.get(alias);
      return username === orgIdentifier;
    });
  }

  /**
   * Returns true if at least one dedicated item is visible (passes filter)
   */
  hasAnyVisibleDedicatedItem(): boolean {
    return Array.from(this.dedicatedItems.keys()).some(alias => this.hasVisibleDedicatedItem(alias));
  }

  /**
   * Persists the list of dedicated orgs to global state
   */
  private persistDedicatedOrgs() {
    this.context.globalState.update('salesforceOrgQuickPick.dedicatedOrgs', [...this.persistedAliases]);
  }

  /**
   * Reorders dedicated items based on current filter configuration
   */
  reorderItems() {
    const filters = getNormalizedOrgFilters();

    this.dedicatedItems.forEach((item, alias) => {
      const order = filters.findIndex(f => simpleGlobMatch(alias, f));
      const newPriority = order === -1 ? 30.99 : 30 + (order * 0.01);

      // Recreate the item with new priority
      item.hide();
      item.dispose();

      const newItem = this.createStatusBarItem(newPriority);
      newItem.text = getAliasDisplayLabel(alias);
      this.applyItemDetails(newItem, alias, this.dedicatedUsernames.get(alias) || alias);

      this.dedicatedItems.set(alias, newItem);
      this.itemOrders.set(alias, order);
    });

    // Update visibility based on filters after reordering
    this.updateVisibilityBasedOnFilters();
  }

  /**
   * Updates visibility for a single dedicated item based on filters
   */
  private updateVisibilityForItem(alias: string) {
    const item = this.dedicatedItems.get(alias);
    if (!item) {
      return;
    }

    const filters = getNormalizedOrgFilters();
    const shouldShow = filters.length === 0 || filters.some(filter => simpleGlobMatch(alias, filter));

    if (shouldShow) {
      item.show();
    } else {
      item.hide();
    }
  }

  /**
   * Updates visibility of all dedicated items based on current filters
   */
  updateVisibilityBasedOnFilters() {
    this.dedicatedItems.forEach((_, alias) => {
      this.updateVisibilityForItem(alias);
    });
  }

  /**
   * Hides all dedicated items (when not in Salesforce project)
   */
  hideAll() {
    this.dedicatedItems.forEach(item => {
      item.hide();
    });
  }

  /**
   * Shows all dedicated items (when back in Salesforce project)
   * Respects filter configuration
   */
  showAll() {
    this.updateVisibilityBasedOnFilters();
  }

  /**
   * Disposes all dedicated items
   */
  dispose() {
    this.dedicatedItems.forEach(item => {
      item.hide();
      item.dispose();
    });
    this.dedicatedItems.clear();
    this.dedicatedUsernames.clear();
    this.itemOrders.clear();
  }
}

/**
 * Builds an interactive tooltip with clickable Salesforce org aliases
 * @param aliases Array of alias names
 * @returns MarkdownString with clickable command links
 */
function buildInteractiveTooltip(aliases: string[]): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;

  // Helper function to encode command arguments
  const enc = (args: unknown[]) => encodeURIComponent(JSON.stringify(args));

  // Centered title
  md.appendMarkdown('<div align="center">**Salesforce Org Quick Pick**</div>\n\n');

  if (aliases.length > 0) {
    aliases.forEach(alias => {
      // Create clickable link for each alias that calls the switch command
      const switchLink = `command:salesforce-org-quick-pick.switchToOrg?${enc([alias])}`;
      md.appendMarkdown(`$(plug) [${alias}](${switchLink} "Switch to ${alias}")\n\n`);
    });

    md.appendMarkdown('---\n\n');
    md.appendMarkdown(`$(layout-menubar) [Pick in command center](command:salesforce-org-quick-pick.switchOrg "Open org selector with built-in filter")\n`);
  } else {
    md.appendMarkdown('**No Salesforce Orgs Found**\n\n');
    md.appendMarkdown('Please authorize orgs using Salesforce CLI first.');
  }

  return md;
}

/**
 * Updates the project-level sfdx-config.json with the new default org
 * @param username The username to set as default
 */
function updateSfdxConfig(username: string) {
  try {
    // Get workspace root
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return;
    }

    const workspaceRoot = workspaceFolders[0].uri.fsPath;
    const configFilePath = path.join(workspaceRoot, '.sfdx', 'sfdx-config.json');

    // Ensure .sfdx directory exists in workspace
    const sfdxDir = path.dirname(configFilePath);
    if (!fs.existsSync(sfdxDir)) {
      fs.mkdirSync(sfdxDir, { recursive: true });
    }

    // Read existing config or create empty object
    let config: any = {};
    if (fs.existsSync(configFilePath)) {
      const configContent = fs.readFileSync(configFilePath, 'utf8');
      config = JSON.parse(configContent);
    }

    // Update default username
    config.defaultusername = username;

    // Write back to file
    fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));
  } catch (error) {
    log(`Error updating project sfdx config: ${error}`);
  }
}

/**
 * Switches to the specified Salesforce org
 * @param alias The org alias to switch to
 * @param statusBarItem The status bar item to update
 * @param openOrgItem The open org status bar item to update
 */
function switchToOrg(alias: string, statusBarItem: vscode.StatusBarItem, openOrgItem?: vscode.StatusBarItem, dedicatedManager?: DedicatedStatusBarManager) {
  // Get the username for this alias
  const { aliasMap } = getSalesforceAliases();
  const username = aliasMap.get(alias);

  if (username) {
    // Show authenticating state
    statusBarItem.text = statusBarItem.text.replace('$(cloud)', '$(loading~spin)');
    if (openOrgItem) {
      openOrgItem.hide();
    }

    // Update sfdx config file (for backward compatibility)
    updateSfdxConfig(username);

    // Use Salesforce CLI to set default org. The extension host can start with
    // cwd "/" (GUI launch on macOS), where `sf config set` without --global
    // fails because there is no DX project. Run it from the workspace root when
    // one is open, and fall back to a global setting otherwise.
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const workspaceRoot = workspaceFolders && workspaceFolders.length > 0
      ? workspaceFolders[0].uri.fsPath
      : undefined;
    const setTargetOrgCommand = workspaceRoot
      ? `sf config set target-org "${alias}"`
      : `sf config set target-org "${alias}" --global`;
    exec(setTargetOrgCommand, { cwd: workspaceRoot ?? os.homedir() }, (error: any, stdout: any, stderr: any) => {
      // Always reset the warning state when the command completes
      statusBarItem.backgroundColor = undefined;
      statusBarItem.text = statusBarItem.text.replace('$(loading~spin)', '$(cloud)');

      if (error) {
        log(`Error setting default org with CLI: ${error}`);
        vscode.window.showErrorMessage(`Failed to set default org: ${error.message}`);
        // Update status bar to show current state
        updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
        return;
      }
      if (stderr) {
        log(`sf config set target-org stderr: ${stderr}`);
      }
      log(`sf config set target-org stdout: ${stdout}`);

      // Update status bar to show the new org
      updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
    });


    log(`Selected org: ${alias} (${username})`);
  } else {
    log(`Could not find username for alias: ${alias}`);
  }
}


/**
 * Gets normalized org filter configurations
 * @returns Array of filter pattern strings
 */
function getNormalizedOrgFilters(): string[] {
  const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
  return config.get('orgFilters', []);
}

type HighlightMode = 'never' | 'whenDedicatedVisible' | 'always';

/**
 * Reads highlight mode from config (supports legacy boolean: true -> always, false -> never)
 */
function getHighlightMode(): HighlightMode {
  const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
  const raw = config.get<boolean | HighlightMode>('highlightCurrentTargetOrgMode', 'always');
  if (raw === true) return 'always';
  if (raw === false) return 'never';
  if (raw === 'whenDedicatedVisible' || raw === 'never' || raw === 'always') return raw;
  return 'always';
}

/**
 * Gets the display label for an alias (short label if configured, otherwise the alias itself)
 * @param alias The org alias
 * @returns The display label to show in the status bar
 */
function getAliasDisplayLabel(alias: string): string {
  const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
  const aliasLabels: { [key: string]: string } = config.get('aliasLabels', {});
  return aliasLabels[alias] || alias;
}

/**
 * Gets the status bar alignment based on configuration
 * @returns StatusBarAlignment.Right if alignStatusBarRight is true, otherwise StatusBarAlignment.Left
 */
function getStatusBarAlignment(): vscode.StatusBarAlignment {
  const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
  const alignRight = config.get('alignStatusBarRight', false);
  return alignRight ? vscode.StatusBarAlignment.Right : vscode.StatusBarAlignment.Left;
}

/**
 * Filters aliases based on configured patterns
 * @param aliases Array of alias names to filter
 * @returns Filtered array of aliases
 */
function filterAliases(aliases: string[]): string[] {
  const filters = getNormalizedOrgFilters();

  // If no filters configured, return all aliases
  if (!filters || filters.length === 0) {
    return aliases;
  }

  const filtered = aliases.filter(alias => {
    // Check if alias matches any of the filter patterns
    const matchesAnyFilter = filters.some(filter => {
      try {
        const matches = simpleGlobMatch(alias, filter);
        return matches;
      } catch (error) {
        // If pattern is invalid, ignore it
        return false;
      }
    });

    // Always include orgs that match the filter patterns
    return matchesAnyFilter;
  });

  return filtered;
}

/**
 * Gets the current default org from project-level sfdx-config.json
 * Only checks project configuration, never global configuration
 * @returns The default org username/alias or null if not set
 */
function getCurrentDefaultOrg(): string | null {
  try {
    // Only check local project config (.sfdx/sfdx-config.json in workspace)
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return null;
    }

    const workspaceRoot = workspaceFolders[0].uri.fsPath;
    const localConfigPath = path.join(workspaceRoot, '.sfdx', 'sfdx-config.json');

    if (!fs.existsSync(localConfigPath)) {
      return null;
    }

    const localConfigContent = fs.readFileSync(localConfigPath, 'utf8');
    const localConfig = JSON.parse(localConfigContent);

    // Check for default username (could be username or alias)
    const defaultOrg = localConfig.defaultusername || localConfig.defaultdevhubusername || null;
    return defaultOrg;
  } catch (error) {
    log(`Error reading project sfdx config: ${error}`);
    return null;
  }
}

/**
 * Updates the status bar based on current default org and project type
 * @param statusBarItem The status bar item to update
 * @param openOrgItem The open org status bar item to update
 */
function updateStatusBarFromConfig(statusBarItem: vscode.StatusBarItem, openOrgItem?: vscode.StatusBarItem, dedicatedManager?: DedicatedStatusBarManager) {
  const defaultOrg = getCurrentDefaultOrg();
  const { aliasMap, readSucceeded } = getSalesforceAliases();

  // Keep dedicated items in sync with alias.json (new/removed aliases, re-authorized usernames)
  if (dedicatedManager) {
    dedicatedManager.syncWithAliasMap(aliasMap, readSucceeded);
  }

  // Always reset to normal state (remove warning colors)
  statusBarItem.backgroundColor = undefined;

  if (defaultOrg) {
    // Check if it's an alias or username
    const alias = Array.from(aliasMap.entries()).find(([_, username]) => username === defaultOrg)?.[0] || defaultOrg;
    const hasVisibleDedicated = dedicatedManager ? dedicatedManager.hasVisibleDedicatedItemForOrg(defaultOrg, aliasMap) : false;

    // Check if we should hide the label when dedicated item exists and is visible
    const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
    const hideLabel = config.get('hideMainLabelWhenDedicatedExists', true) && hasVisibleDedicated;
    const displayLabel = getAliasDisplayLabel(alias);
    statusBarItem.text = hideLabel ? '$(cloud)' : `$(cloud) ${displayLabel}`;

    // Apply highlight color to main picker based on mode: only "always" highlights main when no dedicated visible
    const highlightMode = getHighlightMode();
    const shouldHighlightMain =
      highlightMode === 'always' && !hasVisibleDedicated;
    if (shouldHighlightMain) {
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      statusBarItem.backgroundColor = undefined;
    }

    // Show open org button if setting is enabled
    if (openOrgItem) {
      const showOpenOrgButton = config.get('showOpenOrgButton', true);
      if (showOpenOrgButton) {
        openOrgItem.text = '$(globe)';
        openOrgItem.show();
      } else {
        openOrgItem.hide();
      }
    }

    // Update dedicated items icons and visibility
    if (dedicatedManager) {
      // Convert defaultOrg (which could be alias or username) to username for comparison
      const currentUsername = aliasMap.get(defaultOrg) || defaultOrg;
      dedicatedManager.updateIcons(currentUsername, aliasMap);
      dedicatedManager.updateVisibilityBasedOnFilters();
    }
  } else {
    statusBarItem.text = '$(cloud) Pick org';

    // Hide open org button when no org is selected
    if (openOrgItem) {
      openOrgItem.hide();
    }

    // No current org: clear any highlight left on dedicated items
    if (dedicatedManager) {
      dedicatedManager.updateIcons(null, aliasMap);
    }
  }

  // Show status bar
  statusBarItem.show();

  // Update tooltip based on setting
  const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
  const showTooltip: boolean = config.get('showTooltip', false);

  if (showTooltip) {
    const { aliases: currentAliases } = getSalesforceAliases();
    const filteredCurrentAliases = filterAliases(currentAliases);
    statusBarItem.tooltip = buildInteractiveTooltip(filteredCurrentAliases);
  } else {
    statusBarItem.tooltip = undefined;
  }
}

/**
 * Builds an alias-to-username map from the raw `orgs` object in alias.json,
 * dropping entries whose "username" is actually another alias rather than a
 * real org username. `sf alias set <alias> <alias>` (using an alias as the
 * value instead of a username) silently writes such an entry, and the
 * resulting alias never matches a connected org - so it must not be shown.
 *
 * Key membership alone is not proof: an alias may be named exactly like a real
 * username (e.g. {"dev": "u@x.com", "u@x.com": "u@x.com"}). So a value that is
 * also an alias key is only rejected when no auth file exists for it
 * (`<authDir>/<username>.json`, where the CLI stores authorized orgs).
 * @param orgs Raw alias-to-value object from alias.json
 * @param authDir Directory holding alias.json and the org auth files
 */
function buildValidatedAliasMap(orgs: Record<string, unknown>, authDir: string): Map<string, string> {
  const entries: [string, string][] = Object.entries(orgs).filter(
    (entry): entry is [string, string] =>
      entry[0].trim().length > 0 && typeof entry[1] === 'string' && entry[1].length > 0
  );
  const aliasKeys = new Set(entries.map(([alias]) => alias));
  const isAuthorizedUsername = (value: string) => fs.existsSync(path.join(authDir, `${value}.json`));

  const aliasMap = new Map<string, string>();
  entries.forEach(([alias, value]) => {
    if (aliasKeys.has(value) && !isAuthorizedUsername(value)) {
      log(`Ignoring alias "${alias}": value "${value}" is another alias, not a username`);
      return;
    }
    aliasMap.set(alias, value);
  });
  return aliasMap;
}

interface AliasReadResult {
  aliases: string[];
  aliasMap: Map<string, string>;
  // false when alias.json exists but could not be read or parsed (e.g. caught
  // mid-write). A missing file or an empty `orgs` object is a successful read.
  readSucceeded: boolean;
}

/**
 * Reads and parses Salesforce org aliases from ~/.sfdx/alias.json
 * @returns Sorted aliases, alias-to-username map and whether the read succeeded
 */
function getSalesforceAliases(): AliasReadResult {
  const homeDir = os.homedir();
  const candidatePaths = [
    path.join(homeDir, '.sfdx', 'alias.json'),
    // Alternative locations
    path.join(homeDir, 'sfdx', 'alias.json'),
    path.join(process.env.USERPROFILE || homeDir, '.sfdx', 'alias.json'),
    path.join(process.env.HOME || homeDir, '.sfdx', 'alias.json')
  ];
  const aliasFilePath = candidatePaths.find(candidate => fs.existsSync(candidate));

  if (!aliasFilePath) {
    // No alias file at all: definitively no aliases
    return { aliases: [], aliasMap: new Map(), readSucceeded: true };
  }

  try {
    const aliasData = JSON.parse(fs.readFileSync(aliasFilePath, 'utf8'));

    if (!aliasData.orgs || typeof aliasData.orgs !== 'object') {
      return { aliases: [], aliasMap: new Map(), readSucceeded: true };
    }

    // Extract alias names and create map, then sort alphabetically
    const aliasMap = buildValidatedAliasMap(aliasData.orgs, path.dirname(aliasFilePath));
    const aliases = Array.from(aliasMap.keys()).sort();
    return { aliases, aliasMap, readSucceeded: true };
  } catch (error) {
    log(`Error reading Salesforce aliases: ${error}`);
    return { aliases: [], aliasMap: new Map(), readSucceeded: false };
  }
}

/**
 * Initializes the full extension (only for Salesforce projects)
 */
function initializeExtension(context: vscode.ExtensionContext) {
  log('Salesforce project detected - initializing extension');

  // Create output channel for debugging
  const outputChannel = vscode.window.createOutputChannel('SF Org Quick Pick');
  outputChannel.appendLine('[SF Org Quick Pick] Extension activated');

  // Make output channel available globally for logging
  (global as any).sfOrgOutputChannel = outputChannel;

  const showOutputOnActivation = vscode.workspace.getConfiguration('salesforceOrgQuickPick').get<boolean>('showOutputOnActivation', false);
  if (showOutputOnActivation) {
    outputChannel.show();
  }

  // Get Salesforce aliases and username mapping
  const { aliases: allAliases, aliasMap, readSucceeded: aliasReadSucceeded } = getSalesforceAliases();

  // Apply filters based on configuration
  const filteredAliases = filterAliases(allAliases);

  // Create dedicated status bar manager
  const dedicatedManager = new DedicatedStatusBarManager(context);
  dedicatedManager.loadPersistedOrgs(aliasMap, aliasReadSucceeded);

  // Create status bar item for opening current org (at the end of our block)
  let openOrgItem = vscode.window.createStatusBarItem(getStatusBarAlignment(), 30.98);
  openOrgItem.command = 'salesforce-org-quick-pick.openCurrentOrg';
  openOrgItem.tooltip = 'Open default org in browser';

  // Create status bar item for org switching (after dedicated items)
  let statusBarItem = vscode.window.createStatusBarItem(getStatusBarAlignment(), 30.97);
  statusBarItem.command = 'salesforce-org-quick-pick.switchOrg';

  // Initial update from config
  updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);

  // Setup file watcher for project-level sfdx-config.json to detect changes
  const workspaceFolders = vscode.workspace.workspaceFolders;
  let configFilePath = '';
  if (workspaceFolders && workspaceFolders.length > 0) {
    const workspaceRoot = workspaceFolders[0].uri.fsPath;
    configFilePath = path.join(workspaceRoot, '.sfdx', 'sfdx-config.json');
  }

  // Watch for changes to the project config file
  let configWatcher: fs.StatWatcher | null = null;
  if (configFilePath) {
    configWatcher = fs.watchFile(configFilePath, { persistent: true, interval: 500 }, (curr: fs.Stats, prev: fs.Stats) => {
      if (curr.mtime !== prev.mtime) {
        log('Detected config file change, updating status bar');
        updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
      }
    });
  }

  // Also watch for changes to alias.json (global)
  const homeDir = os.homedir();
  const aliasFilePath = path.join(homeDir, '.sfdx', 'alias.json');
  const aliasWatcher = fs.watchFile(aliasFilePath, { persistent: true, interval: 1000 }, (curr, prev) => {
    if (curr.mtime !== prev.mtime) {
      updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
    }
  });

  // Create disposables for file watchers
  const configFileWatcherDisposable = {
    dispose: () => {
      if (configFilePath) {
        fs.unwatchFile(configFilePath);
      }
    }
  };

  const aliasFileWatcherDisposable = {
    dispose: () => {
      fs.unwatchFile(aliasFilePath);
    }
  };

  // Command to show QuickPick with filtered aliases
  // SFDX action items matching official extension (label -> vs code command)
  const SFDX_ACTION_ITEMS: Array<{ label: string; command: string }> = [
    { label: 'SFDX: Authorize an Org', command: 'sf.org.login.web' },
    { label: 'SFDX: Authorize a Dev Hub', command: 'sf.org.login.web.dev.hub' },
    { label: 'SFDX: Create a Default Scratch Org...', command: 'sf.org.create' },
    { label: 'SFDX: Authorize an Org using Session ID', command: 'sf.org.login.access.token' },
    { label: 'SFDX: Remove Deleted and Expired Orgs', command: 'sf.org.list.clean' }
  ];

  const SHOW_ALL_ORGS_LABEL = 'Show all authorized orgs';
  const SHOW_FILTERED_ORGS_LABEL = 'Show filtered orgs only';

  let disposable = vscode.commands.registerCommand('salesforce-org-quick-pick.switchOrg', async function () {
    // Get fresh filtered aliases in case configuration changed
    const { aliases: currentAliases, aliasMap } = getSalesforceAliases();
    const filteredCurrentAliases = filterAliases(currentAliases);
    const filters = getNormalizedOrgFilters();
    const isFiltering = filters.length > 0 && filteredCurrentAliases.length < currentAliases.length;

    const buildOrgItemsFromAliases = (aliasesToShow: string[]) => {
      const currentDefaultOrg = getCurrentDefaultOrg();
      const sortedAliases = [...aliasesToShow].sort((a, b) => {
        const aIsCurrent = currentDefaultOrg && (currentDefaultOrg === a || currentDefaultOrg === aliasMap.get(a));
        const bIsCurrent = currentDefaultOrg && (currentDefaultOrg === b || currentDefaultOrg === aliasMap.get(b));
        if (aIsCurrent && !bIsCurrent) return -1;
        if (!aIsCurrent && bIsCurrent) return 1;
        return 0;
      });
      return sortedAliases.map(alias => {
        const username = aliasMap.get(alias) || alias;
        const isCurrentTargetOrg = currentDefaultOrg === alias || currentDefaultOrg === username;
        return {
          label: alias,
          detail: username,
          iconPath: new vscode.ThemeIcon(isCurrentTargetOrg ? 'plug' : 'cloud'),
          buttons: [
            { iconPath: new vscode.ThemeIcon('globe'), tooltip: 'Open org in browser' },
            {
              iconPath: dedicatedManager.hasDedicatedItem(alias) ? new vscode.ThemeIcon('remove') : new vscode.ThemeIcon('add'),
              tooltip: dedicatedManager.hasDedicatedItem(alias) ? 'Remove dedicated button from the status bar' : 'Add dedicated button to the status bar'
            }
          ]
        };
      });
    };

    const buildQuickPickItems = (aliasesToShow: string[], showAllMode: boolean): vscode.QuickPickItem[] => {
      const orgItems = buildOrgItemsFromAliases(aliasesToShow);
      const sfdxItems: vscode.QuickPickItem[] = SFDX_ACTION_ITEMS.map(({ label }) => ({
        label,
        iconPath: new vscode.ThemeIcon('add')
      }));
      const separatorItem: vscode.QuickPickItem = { label: '', kind: vscode.QuickPickItemKind.Separator };
      const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
      const organizationsFirst = config.get('organizationsFirst', true);

      const toggleFilterItem: vscode.QuickPickItem = {
        label: showAllMode ? SHOW_FILTERED_ORGS_LABEL : SHOW_ALL_ORGS_LABEL,
        iconPath: new vscode.ThemeIcon('three-bars')
      };
      const showToggle = isFiltering;

      let baseItems: vscode.QuickPickItem[];
      if (organizationsFirst) {
        baseItems = orgItems.length > 0
          ? [...orgItems, separatorItem, ...(showToggle ? [toggleFilterItem] : []), ...sfdxItems]
          : sfdxItems;
      } else {
        baseItems = [...sfdxItems, separatorItem, ...(showToggle ? [toggleFilterItem] : []), ...orgItems];
      }
      return baseItems;
    };

    let showingAllOrgs = false;
    let quickPickItems = buildQuickPickItems(filteredCurrentAliases, showingAllOrgs);

    const quickPick = vscode.window.createQuickPick();
    quickPick.items = quickPickItems;
    quickPick.title = 'Salesforce Org Quick Pick';
    quickPick.placeholder = 'Select an org to set as default';
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;

    quickPick.onDidTriggerItemButton(async (event) => {
      const alias = event.item.label;
      const username = aliasMap.get(alias);
      const buttonIndex = event.item.buttons?.indexOf(event.button) ?? -1;

      if (username) {
        try {
          if (buttonIndex === 0) {
            // First button: Open org in browser
            // Get browser preference from settings
            const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
            const browser = config.get('browser', 'default');

            // Build the command with browser option if not default
            let command = `sf org open --target-org "${username}"`;
            if (browser !== 'default') {
              command += ` --browser ${browser}`;
            }

            // Execute command silently in background
            exec(command, (error: any, stdout: any, stderr: any) => {
              if (error) {
                log(`Error opening org: ${error}`);
                vscode.window.showErrorMessage(`Failed to open Salesforce org: ${error.message}`);
                return;
              }
              if (stderr) {
                log(`sf org open stderr: ${stderr}`);
              }
              log(`sf org open stdout: ${stdout}`);
            });

            // Show brief success message
            vscode.window.showInformationMessage(`Opening Salesforce org "${alias}" in ${browser === 'default' ? 'default browser' : browser}...`);

            // Close the QuickPick
            quickPick.hide();
          } else if (buttonIndex === 1) {
            // Second button: Toggle dedicated quick access
            dedicatedManager.toggleDedicatedItem(alias, username);
            // Recompute highlight, main label and dedicated icons for the new set of items
            updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
            // Update the quick pick to reflect the change
            quickPick.items = quickPick.items.map(item => {
              if (item.label === alias) {
                return {
                  ...item,
                  buttons: [
                    item.buttons![0],
                    {
                      iconPath: dedicatedManager.hasDedicatedItem(alias) ? new vscode.ThemeIcon('remove') : new vscode.ThemeIcon('add'),
                      tooltip: dedicatedManager.hasDedicatedItem(alias) ? 'Remove dedicated button from the status bar' : 'Add dedicated button to the status bar'
                    }
                  ]
                };
              }
              return item;
            });
          }
        } catch (error) {
          log(`Error: ${error}`);
          vscode.window.showErrorMessage('Failed to execute command. Make sure Salesforce CLI is installed.');
        }
      } else {
        log(`Could not find username for alias: ${alias}`);
      }
    });

    quickPick.onDidAccept(async () => {
      const selectedItem = quickPick.selectedItems[0];
      if (selectedItem) {
        if (selectedItem.label === SHOW_ALL_ORGS_LABEL) {
          showingAllOrgs = true;
          quickPick.items = buildQuickPickItems(currentAliases, showingAllOrgs);
          quickPick.placeholder = 'Showing all authorized orgs (filter bypassed until you close)';
          return;
        }
        if (selectedItem.label === SHOW_FILTERED_ORGS_LABEL) {
          showingAllOrgs = false;
          quickPick.items = buildQuickPickItems(filteredCurrentAliases, showingAllOrgs);
          quickPick.placeholder = 'Select an org to set as default';
          return;
        }
        const action = SFDX_ACTION_ITEMS.find(a => a.label === selectedItem.label);
        if (action) {
          quickPick.hide();
          try {
            await vscode.commands.executeCommand(action.command);
          } catch {
            const openExtButton = 'Salesforce Org Management';
            const result = await vscode.window.showInformationMessage(
              'This action requires the official Salesforce Org Management extension to be enabled.',
              openExtButton
            );
            if (result === openExtButton) {
              await new Promise(resolve => setTimeout(resolve, 100));
              await vscode.commands.executeCommand('extension.open', 'salesforce.salesforcedx-vscode-org');
            }
          }
        } else {
          switchToOrg(selectedItem.label, statusBarItem, openOrgItem, dedicatedManager);
        }
      }
      quickPick.hide();
    });

    quickPick.show();
  });

  // Command to switch directly to a specific org (called from tooltip links)
  let switchToOrgDisposable = vscode.commands.registerCommand('salesforce-org-quick-pick.switchToOrg', async function (alias: string) {
    switchToOrg(alias, statusBarItem, openOrgItem, dedicatedManager);
  });

  // Command to switch to dedicated org (set as default)
  let openDedicatedOrgDisposable = vscode.commands.registerCommand('salesforce-org-quick-pick.openDedicatedOrg', async function (alias: string, username: string) {
    // Switch to the org by setting it as default
    switchToOrg(alias, statusBarItem, openOrgItem, dedicatedManager);
  });

  // Command to open current org in browser
  let openCurrentOrgDisposable = vscode.commands.registerCommand('salesforce-org-quick-pick.openCurrentOrg', async function () {
    const currentOrg = getCurrentDefaultOrg();
    if (currentOrg) {
      try {
        // Get browser preference from settings
        const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
        const browser = config.get('browser', 'default');

        // Build the command with browser option if not default
        let command = `sf org open --target-org "${currentOrg}"`;
        if (browser !== 'default') {
          command += ` --browser ${browser}`;
        }

        // Execute command silently in background
        exec(command, (error: any, stdout: any, stderr: any) => {
          if (error) {
            log(`Error opening org: ${error}`);
            vscode.window.showErrorMessage(`Failed to open Salesforce org: ${error.message}`);
            return;
          }
          if (stderr) {
            log(`sf org open stderr: ${stderr}`);
          }
          log(`sf org open stdout: ${stdout}`);
        });

        // Show brief success message
        vscode.window.showInformationMessage(`Opening Salesforce org in ${browser === 'default' ? 'default browser' : browser}...`);
      } catch (error) {
        log(`Error opening org: ${error}`);
        vscode.window.showErrorMessage('Failed to open Salesforce org. Make sure Salesforce CLI is installed.');
      }
    } else {
      vscode.window.showWarningMessage('No Salesforce org is currently selected.');
    }
  });

  // Function to update tooltip when configuration changes
  const updateTooltip = () => {
    const config = vscode.workspace.getConfiguration('salesforceOrgQuickPick');
    const showTooltip: boolean = config.get('showTooltip', false);

    if (showTooltip) {
      const { aliases: currentAliases } = getSalesforceAliases();
      const filteredCurrentAliases = filterAliases(currentAliases);
      statusBarItem.tooltip = buildInteractiveTooltip(filteredCurrentAliases);
    } else {
      statusBarItem.tooltip = undefined;
    }
  };

  // Listen for configuration changes
  const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('salesforceOrgQuickPick')) {
      updateTooltip();
      updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);

      // Reorder dedicated items if orgFilters changed; then re-apply full status so highlight is not lost
      if (event.affectsConfiguration('salesforceOrgQuickPick.orgFilters')) {
        dedicatedManager.reorderItems();
        updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
      }

      // If alignment changed, recreate all items at the new position
      if (event.affectsConfiguration('salesforceOrgQuickPick.alignStatusBarRight')) {
        // Store current state before disposing
        const currentText = statusBarItem.text;
        const currentTooltip = statusBarItem.tooltip;
        const currentBackgroundColor = statusBarItem.backgroundColor;
        const openOrgText = openOrgItem.text;
        const oldStatusBarItem = statusBarItem;
        const oldOpenOrgItem = openOrgItem;

        // Dispose old items
        statusBarItem.hide();
        statusBarItem.dispose();
        openOrgItem.hide();
        openOrgItem.dispose();

        // Recreate items with new alignment
        statusBarItem = vscode.window.createStatusBarItem(getStatusBarAlignment(), 30.97);
        statusBarItem.command = 'salesforce-org-quick-pick.switchOrg';
        statusBarItem.text = currentText;
        statusBarItem.tooltip = currentTooltip;
        statusBarItem.backgroundColor = currentBackgroundColor;

        openOrgItem = vscode.window.createStatusBarItem(getStatusBarAlignment(), 30.98);
        openOrgItem.command = 'salesforce-org-quick-pick.openCurrentOrg';
        openOrgItem.tooltip = 'Open default org in browser';
        openOrgItem.text = openOrgText;

        // Recreate dedicated items with new alignment
        dedicatedManager.reorderItems();

        // Update the status bar
        updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);

        // Replace the disposed items in subscriptions. indexOf must use the OLD
        // references: the new items are not registered yet, and indexOf(-1) with
        // splice would remove an unrelated subscription.
        const replacements: [vscode.StatusBarItem, vscode.StatusBarItem][] = [
          [oldStatusBarItem, statusBarItem],
          [oldOpenOrgItem, openOrgItem]
        ];
        replacements.forEach(([oldItem, newItem]) => {
          const index = context.subscriptions.indexOf(oldItem);
          if (index !== -1) {
            context.subscriptions.splice(index, 1, newItem);
          } else {
            context.subscriptions.push(newItem);
          }
        });
      }
    }
  });

  // Listen for workspace folder changes
  const workspaceChangeDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    // Stop watching old config file
    if (configFilePath) {
      fs.unwatchFile(configFilePath);
    }

    // Update config file path for new workspace
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders && workspaceFolders.length > 0) {
      const workspaceRoot = workspaceFolders[0].uri.fsPath;
      configFilePath = path.join(workspaceRoot, '.sfdx', 'sfdx-config.json');

      // Start watching new config file
      fs.watchFile(configFilePath, { persistent: true, interval: 500 }, (curr, prev) => {
        if (curr.mtime !== prev.mtime) {
          log('Detected config file change, updating status bar');
          updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
        }
      });
    }

    updateStatusBarFromConfig(statusBarItem, openOrgItem, dedicatedManager);
  });

  // Create disposable for dedicated manager
  const dedicatedManagerDisposable = {
    dispose: () => {
      dedicatedManager.dispose();
    }
  };

  context.subscriptions.push(statusBarItem);
  context.subscriptions.push(openOrgItem);
  context.subscriptions.push(disposable);
  context.subscriptions.push(switchToOrgDisposable);
  context.subscriptions.push(openDedicatedOrgDisposable);
  context.subscriptions.push(openCurrentOrgDisposable);
  context.subscriptions.push(configChangeDisposable);
  context.subscriptions.push(workspaceChangeDisposable);
  context.subscriptions.push(configFileWatcherDisposable);
  context.subscriptions.push(aliasFileWatcherDisposable);
  context.subscriptions.push(dedicatedManagerDisposable);
}

export async function activate(context: vscode.ExtensionContext) {
  // Recover the user's real PATH from their login shell before any `sf` call.
  // GUI-launched hosts (e.g. Cursor from the Dock) hand the extension host a
  // minimal PATH that omits /usr/local/bin, so `sf` would be "command not found".
  await ensureShellPath();
  initializeExtension(context);
}

function simpleGlobMatch(text: string, pattern: string): boolean {
  // First escape special characters (except * and ? which are wildcards)
  // Then convert wildcards to RegExp equivalents
  const regexPattern = '^' + pattern
    .replace(/[-/\\^$+.()|[\]{}]/g, '\\$&')  // Escape special characters except * and ?
    .replace(/\*/g, '.*')   // *  → .*
    .replace(/\?/g, '.')    // ?  → .
  + '$';

  const regex = new RegExp(regexPattern);
  return regex.test(text);
}


export function deactivate() {}