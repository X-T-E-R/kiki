import { readFile } from "node:fs/promises";

import * as vscode from "vscode";

import type { VscodeIntegrationSettings } from "./settings";
import { VscodeHostBridge } from "./vscode-host-bridge";
import type { WebviewConnection } from "./webview-connection";

export class KikiWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly webviews = new Set<vscode.Webview>();
  private readonly bridge: VscodeHostBridge;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private connection: WebviewConnection,
    settings: VscodeIntegrationSettings,
  ) {
    this.bridge = new VscodeHostBridge(connection, settings);
  }

  updateSettings(settings: VscodeIntegrationSettings): void {
    this.bridge.updateSettings(settings);
    for (const webview of this.webviews) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      void webview.postMessage({ channel: "kiki.vscode-host.settingsChanged", settings });
    }
  }

  dispose(): void {
    for (const webview of this.webviews) this.detachWebview(webview);
    this.webviews.clear();
  }

  private detachWebview(webview: vscode.Webview): void {
    this.webviews.delete(webview);
    void this.bridge.releaseOwner(webview).catch((error) => console.error("Kiki media save cleanup failed", error));
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    await this.setupWebview(webviewView.webview);
    webviewView.onDidDispose(() => this.detachWebview(webviewView.webview));
  }

  createPanel(): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel("kikiPanel", "Kiki", vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.guiRoot],
    });
    void this.setupWebview(panel.webview);
    panel.onDidDispose(() => this.detachWebview(panel.webview));
    return panel;
  }

  async reloadAllWebviews(connection: WebviewConnection): Promise<void> {
    this.connection = connection;
    this.bridge.updateConnection(connection);
    await Promise.all(Array.from(this.webviews, (webview) => this.loadHtml(webview)));
  }

  private get guiRoot(): vscode.Uri {
    return vscode.Uri.joinPath(this.extensionUri, "media", "gui");
  }

  private async setupWebview(webview: vscode.Webview): Promise<void> {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [this.guiRoot],
    };
    this.webviews.add(webview);
    webview.onDidReceiveMessage(async (message: unknown) => {
      const response = await this.bridge.handle(message, webview);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      if (response !== null) await webview.postMessage(response);
    });
    await this.loadHtml(webview);
  }

  private async loadHtml(webview: vscode.Webview): Promise<void> {
    const source = await readFile(vscode.Uri.joinPath(this.guiRoot, "index.html").fsPath, "utf8");
    await this.bridge.releaseOwner(webview, false);
    webview.html = this.renderHtml(source, webview);
  }

  private renderHtml(source: string, webview: vscode.Webview): string {
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `img-src ${webview.cspSource} data: blob: ${this.connection.restOrigin}`,
      `font-src ${webview.cspSource} data:`,
      `media-src ${webview.cspSource} data: blob: ${this.connection.restOrigin}`,
      `connect-src ${webview.cspSource} ${this.connection.restOrigin} ${this.connection.socketOrigin}`,
      `worker-src ${webview.cspSource} blob:`,
      `script-src ${webview.cspSource} 'nonce-${nonce}'`,
    ].join("; ");
    const head = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    return source
      .replace("<head>", `<head>${head}`)
      .replaceAll(/<script(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`)
      .replaceAll(/\b(src|href)="(?![a-z]+:|data:|#)([^"?]+)([^"]*)"/gi, (_match, attribute, path, suffix) => {
        const segments = String(path).replace(/^\.\//, "").replace(/^\//, "").split("/");
        const uri = webview.asWebviewUri(vscode.Uri.joinPath(this.guiRoot, ...segments));
        return `${attribute}="${uri.toString()}${suffix}"`;
      });
  }
}
