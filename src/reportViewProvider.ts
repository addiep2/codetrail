import * as vscode from 'vscode';

interface StatsPayload {
    edits: number;
    pastes: number;
    pauses: number;
    events: Array<{ time: number; type: string; size: number }>;
}

export class ReportViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'codetrail.reportView';
    private _view?: vscode.WebviewView;
    private _lastStats?: StatsPayload;

    resolveWebviewView(webviewView: vscode.WebviewView) {
        this._view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this._getHtml();
        // re-send latest stats when the view is (re)opened
        if (this._lastStats) {
            this.updateStats(this._lastStats);
        }
    }

    public updateStats(stats: StatsPayload) {
        this._lastStats = stats;
        this._view?.webview.postMessage({
            type: 'stats',
            edits: stats.edits,
            pastes: stats.pastes,
            pauses: stats.pauses,
            events: stats.events.slice(-200), // cap what we ship to the view
        });
    }

    private _getHtml(): string {
        return /* html */ `<!DOCTYPE html>
<html>
<body style="font-family: var(--vscode-font-family); padding: 8px; color: var(--vscode-foreground);">
    <div>Edits: <b id="edits">0</b></div>
    <div>Bulk inserts: <b id="pastes">0</b></div>
    <div>Pauses: <b id="pauses">0</b></div>

    <h4 style="margin: 12px 0 4px;">Timeline</h4>
    <div id="timeline"></div>

    <script>
        const COLORS = {
            'bulk-insert': 'var(--vscode-charts-orange)',
            'pause': 'var(--vscode-charts-blue)',
            'untracked-change': 'var(--vscode-charts-red)',
        };
        const LABELS = {
            'bulk-insert': (e) => \`Pasted/inserted \${e.size} chars\`,
            'pause': (e) => \`Paused \${Math.round(e.size / 1000)}s\`,
            'untracked-change': (e) =>
                \`Changed \${e.size >= 0 ? '+' : ''}\${e.size} chars while untracked\`,
        };

        function fmtTime(epoch) {
            return new Date(epoch).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }

        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (msg.type !== 'stats') return;

            document.getElementById('edits').textContent = msg.edits;
            document.getElementById('pastes').textContent = msg.pastes;
            document.getElementById('pauses').textContent = msg.pauses;

            const timeline = document.getElementById('timeline');
            timeline.innerHTML = '';
            if (!msg.events || msg.events.length === 0) {
                timeline.innerHTML = '<i style="opacity:0.7">No notable events yet</i>';
                return;
            }
            for (const e of msg.events.slice().reverse()) {  // newest first
                const row = document.createElement('div');
                row.style.cssText =
                    'display:flex; gap:6px; align-items:baseline; padding:2px 0; font-size:12px;';
                const dot = document.createElement('span');
                dot.style.cssText =
                    'width:8px; height:8px; border-radius:50%; flex-shrink:0; background:' +
                    (COLORS[e.type] || 'var(--vscode-foreground)');
                const time = document.createElement('span');
                time.style.opacity = '0.7';
                time.textContent = fmtTime(e.time);
                const label = document.createElement('span');
                label.textContent = LABELS[e.type] ? LABELS[e.type](e) : e.type;
                row.append(dot, time, label);
                timeline.appendChild(row);
            }
        });
    </script>
</body>
</html>`;
    }
}