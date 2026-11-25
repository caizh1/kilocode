/** 面板的输入框先于完整聊天资源加载。两个入口共用一次 VS Code API。 */
export function sideChatComposer(nonce: string, chinese: boolean, quote?: string) {
  const strings = chinese
    ? { title: "侧边对话", preparing: "正在准备侧边对话…", waiting: "等待会话就绪并发送…", label: "输入侧边对话消息", send: "发送" }
    : { title: "Side chat", preparing: "Preparing side chat…", waiting: "Waiting for the side chat to send…", label: "Write a side chat message", send: "Send" }

  const initial = JSON.stringify(quote ? quote.split("\n").map((line) => `> ${line}`).join("\n") + "\n\n" : "").replaceAll("<", "\\u003c")

  return `
  <style>
    #side-chat-composer { display: flex; flex-direction: column; height: 100%; box-sizing: border-box; gap: 12px; padding: 12px; }
    #side-chat-composer form { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin-top: auto; }
    #side-chat-composer textarea { flex: 1 1 10rem; min-width: 0; min-height: 56px; box-sizing: border-box; padding: 8px;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-widget-border));
      font: inherit; resize: vertical; }
    #side-chat-composer button { padding: 6px 10px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; }
    #side-chat-composer textarea:focus-visible, #side-chat-composer button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    #side-chat-composer ~ #root { visibility: hidden; height: 0; }
  </style>
  <section id="side-chat-composer" aria-label="${strings.title}">
    <header class="side-chat-parent">${strings.title}</header>
    <div id="side-chat-composer-status" role="status">${strings.preparing}</div>
    <form>
      <textarea class="prompt-input" aria-label="${strings.label}" placeholder="${strings.label}"></textarea>
      <button type="submit">${strings.send}</button>
    </form>
  </section>
  <script nonce="${nonce}">
    (() => {
      const api = globalThis.__chipmateWebviewApi ??= acquireVsCodeApi();
      const shell = document.getElementById("side-chat-composer");
      const form = shell.querySelector("form");
      const input = shell.querySelector("textarea");
      const submit = shell.querySelector("button");
      const status = document.getElementById("side-chat-composer-status");
      let composing = false, takeover = false, session, sent, receipt;
      const observe = new MutationObserver(() => handoff());
      const handoff = () => {
        if (!takeover || composing || sent !== undefined) return;
        const target = document.querySelector("#root textarea.prompt-input");
        if (!target || (session && (target.dataset.sideWritable !== session || receipt !== undefined))) return;
        observe.disconnect();
        const focused = document.activeElement === input;
        const start = input.selectionStart, end = input.selectionEnd, text = input.value;
        shell.remove();
        window.dispatchEvent(new MessageEvent("message", { data: { type: "setChatBoxMessage", text, selectionStart: start, selectionEnd: end, focused } }));
        window.removeEventListener("message", receive);
      };
      const receive = ({ data }) => {
        if (data?.type === "sideChat.composerReady") {
          takeover = true;
          session = data.sessionID;
          observe.observe(document.getElementById("root"), {
            childList: true, subtree: true, attributes: true, attributeFilter: ["data-side-writable"],
          });
          handoff();
        }
        if (data?.type !== "sideChat.composerResult") return;
        if (data.ok) {
          if (input.value === sent) input.value = "";
          receipt = undefined;
        } else status.textContent = data.error ?? "";
        sent = undefined;
        submit.disabled = false;
        handoff();
      };
      window.addEventListener("message", receive);
      input.addEventListener("compositionstart", () => { composing = true; });
      input.addEventListener("compositionend", () => { composing = false; requestAnimationFrame(handoff); });
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (composing || sent !== undefined || !input.value.trim()) return;
        sent = input.value;
        submit.disabled = true;
        status.textContent = ${JSON.stringify(strings.waiting)};
        if (receipt?.text !== sent) {
          receipt = { text: sent, id: "msg_" + Date.now().toString(16).padStart(12, "0") + "0000" + crypto.randomUUID().replaceAll("-", "") };
        }
        api.postMessage({ type: "sideChat.composerSend", text: sent, messageID: receipt.id });
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !composing) {
          event.preventDefault();
          form.requestSubmit();
        }
      });
      input.value = ${initial};
      input.focus();
      api.postMessage({ type: "sideChat.composerReady" });
      input.setSelectionRange(input.value.length, input.value.length);
    })();
  </script>`
}
