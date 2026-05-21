// Slack to Markdown — content script
// Auto-scrolls the active Slack conversation and downloads it as a .md file

(function () {
  const BTN_ID = "slack-md-btn";
  let isRunning = false;

  // ── Utilities ─────────────────────────────────────────────────────────────

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function slugify(text) {
    return text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80);
  }

  function formatNow() {
    return new Date().toLocaleString("en-GB", {
      weekday: "short", day: "numeric", month: "short",
      year: "numeric", hour: "2-digit", minute: "2-digit",
    });
  }

  // ── Button ─────────────────────────────────────────────────────────────────

  function setBtn(label, disabled) {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.textContent = label;
    btn.disabled = !!disabled;
  }

  function injectButton() {
    if (document.getElementById(BTN_ID)) return;
    const btn = document.createElement("button");
    btn.id = BTN_ID;
    btn.textContent = "Download .md";
    btn.title = "Scroll & download this Slack conversation as Markdown";
    btn.addEventListener("click", () => {
      if (!isRunning) run();
    });
    document.body.appendChild(btn);
  }

  // ── Conversation title ─────────────────────────────────────────────────────

  function getTitle() {
    // Channel header name
    const channelName =
      document.querySelector("[data-qa='channel_name']")?.textContent?.trim() ||
      document.querySelector(".p-view_header__channel_title")?.textContent?.trim() ||
      document.querySelector(".p-ia__nav__user__name")?.textContent?.trim();
    if (channelName) return channelName;
    // Fall back to page title (strip " | Slack" suffix)
    return document.title.replace(/\s*[|—]\s*Slack.*$/i, "").trim() || "slack-conversation";
  }

  // ── Scroll container ───────────────────────────────────────────────────────

  function findScrollContainer() {
    return (
      document.querySelector("[data-qa='message_pane'] .c-scrollbar__hider") ||
      document.querySelector(".p-message_pane__scrollable_area") ||
      document.querySelector(".c-virtual_list__scroll_container") ||
      document.querySelector(".c-scrollbar__hider")
    );
  }

  // ── Scroll to top ──────────────────────────────────────────────────────────
  // Slack uses a virtual list — scrolling up triggers batch loads.
  // We scroll to 0, wait 800ms, check if scrollHeight grew (new messages loaded),
  // and repeat until height is stable for 3 consecutive ticks.

  async function scrollToTop(container) {
    let lastHeight = 0;
    let stableCount = 0;
    while (stableCount < 3) {
      container.scrollTop = 0;
      await sleep(900);
      const h = container.scrollHeight;
      if (h === lastHeight) {
        stableCount++;
      } else {
        stableCount = 0;
        lastHeight = h;
      }
    }
  }

  // ── Markdown converter (reused from chatgpt-to-md pattern) ─────────────────

  function nodeToMd(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    const children = () => Array.from(node.childNodes).map(nodeToMd).join("");
    switch (tag) {
      case "br": return "\n";
      case "p": return children() + "\n\n";
      case "strong": case "b": return `**${children()}**`;
      case "em": case "i": return `_${children()}_`;
      case "s": case "del": return `~~${children()}~~`;
      case "code": {
        if (node.parentElement?.tagName.toLowerCase() === "pre") return node.textContent;
        return `\`${node.textContent}\``;
      }
      case "pre": {
        const codeEl = node.querySelector("code");
        const lang = codeEl ? (codeEl.className.match(/language-(\S+)/) || [])[1] || "" : "";
        const text = (codeEl || node).textContent;
        return `\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
      }
      case "h1": return `# ${children()}\n\n`;
      case "h2": return `## ${children()}\n\n`;
      case "h3": return `### ${children()}\n\n`;
      case "ul": {
        const items = Array.from(node.querySelectorAll(":scope > li"))
          .map((li) => `- ${li.textContent.trim()}`).join("\n");
        return items + "\n\n";
      }
      case "ol": {
        const items = Array.from(node.querySelectorAll(":scope > li"))
          .map((li, i) => `${i + 1}. ${li.textContent.trim()}`).join("\n");
        return items + "\n\n";
      }
      case "li": return children();
      case "a": {
        const href = node.getAttribute("href") || "";
        const text = children().trim();
        return href && !href.startsWith("javascript") ? `[${text}](${href})` : text;
      }
      case "blockquote": return `> ${children().trim()}\n\n`;
      case "hr": return "\n---\n\n";
      default: return children();
    }
  }

  function elToMd(el) {
    return nodeToMd(el).replace(/\n{3,}/g, "\n\n").trim();
  }

  // ── Parse a single message element ────────────────────────────────────────

  function parseMessageEl(el) {
    const sender =
      el.querySelector("[data-qa='message_sender_name']")?.textContent?.trim() ||
      el.querySelector(".c-message__sender_button")?.textContent?.trim() ||
      el.querySelector(".c-message_kit__sender")?.textContent?.trim() ||
      null;

    // Timestamps live in <a class="c-timestamp"> — the `title` attr has the full string
    const tsEl =
      el.querySelector("[data-qa='timestamp']") ||
      el.querySelector(".c-timestamp");
    const timestamp = tsEl?.getAttribute("title") || tsEl?.textContent?.trim() || null;

    const textEl =
      el.querySelector("[data-qa='message-text']") ||
      el.querySelector(".p-rich_text_block") ||
      el.querySelector(".c-message_kit__text");
    const text = textEl ? elToMd(textEl) : null;

    const repliesBtn = el.querySelector("[data-qa='replies_button']");
    const hasThread = !!repliesBtn;

    return { sender, timestamp, text, hasThread, repliesBtn };
  }

  // ── Capture thread replies ─────────────────────────────────────────────────

  async function captureThread(repliesBtn) {
    repliesBtn.click();
    await sleep(1800);

    const panel =
      document.querySelector("[data-qa='thread_view']") ||
      document.querySelector(".p-flexpane__content");

    if (!panel) return [];

    const replies = [];
    const msgEls = panel.querySelectorAll(
      "[data-qa='virtual-list-item'] [data-qa='message_container'], " +
      "[data-qa='virtual-list-item'] .c-message_kit__background"
    );

    msgEls.forEach((el) => {
      const { sender, timestamp, text } = parseMessageEl(el);
      if (text) replies.push({ sender, timestamp, text });
    });

    // Close the thread panel
    const closeBtn =
      document.querySelector("[data-qa='close_flexpane']") ||
      document.querySelector(".p-flexpane__header_close_btn") ||
      document.querySelector("[aria-label='Close']");
    if (closeBtn) {
      closeBtn.click();
    } else {
      // Fallback: dispatch Escape
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
    await sleep(500);

    return replies;
  }

  // ── Collect all messages ───────────────────────────────────────────────────

  async function collectMessages() {
    const listItems = document.querySelectorAll("[data-qa='virtual-list-item']");
    const messages = [];
    let threadCount = 0;

    for (const item of listItems) {
      const msgEl =
        item.querySelector("[data-qa='message_container']") ||
        item.querySelector(".c-message_kit__background");
      if (!msgEl) continue;

      const { sender, timestamp, text, hasThread, repliesBtn } = parseMessageEl(msgEl);
      if (!text && !sender) continue;

      const msg = { sender, timestamp, text, replies: [] };

      if (hasThread && repliesBtn) {
        threadCount++;
        setBtn(`Threads… (${threadCount})`, true);
        msg.replies = await captureThread(repliesBtn);
      }

      messages.push(msg);
    }

    return messages;
  }

  // ── Build Markdown ─────────────────────────────────────────────────────────

  function buildMarkdown(title, messages) {
    const lines = [];
    lines.push(`# Slack — ${title}`);
    lines.push(`Exported: ${formatNow()}\n`);
    lines.push("---\n");

    for (const msg of messages) {
      const header = [
        msg.sender ? `**${msg.sender}**` : null,
        msg.timestamp || null,
      ]
        .filter(Boolean)
        .join(" · ");

      if (header) lines.push(header);
      if (msg.text) lines.push(msg.text);

      for (const reply of msg.replies) {
        const rHeader = [
          reply.sender ? `**${reply.sender}**` : null,
          reply.timestamp || null,
        ]
          .filter(Boolean)
          .join(" · ");
        if (rHeader) lines.push(`  ↳ ${rHeader}`);
        if (reply.text) {
          // Indent reply text
          lines.push(
            reply.text
              .split("\n")
              .map((l) => (l ? `  ${l}` : l))
              .join("\n")
          );
        }
      }

      lines.push("\n---\n");
    }

    return lines.join("\n");
  }

  // ── Download ───────────────────────────────────────────────────────────────

  function download(content, filename) {
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ── Main run ───────────────────────────────────────────────────────────────

  async function run() {
    isRunning = true;
    try {
      const title = getTitle();

      const container = findScrollContainer();
      if (!container) {
        alert("Slack to Markdown: couldn't find the message pane. Open a channel or DM first.");
        return;
      }

      setBtn("Scrolling…", true);
      await scrollToTop(container);

      setBtn("Capturing…", true);
      const messages = await collectMessages();

      if (!messages.length) {
        alert("Slack to Markdown: no messages found. Try opening a channel or DM.");
        return;
      }

      const md = buildMarkdown(title, messages);
      const filename = `slack-${slugify(title)}-${new Date().toISOString().slice(0, 10)}.md`;
      download(md, filename);

      setBtn("Done!", true);
      await sleep(2000);
    } catch (err) {
      console.error("[slack-to-md]", err);
      alert("Slack to Markdown: something went wrong. Check the console for details.");
    } finally {
      setBtn("Download .md", false);
      isRunning = false;
    }
  }

  // ── Init ───────────────────────────────────────────────────────────────────

  injectButton();

  // Slack is a SPA — re-inject the button after navigation
  const observer = new MutationObserver(() => { injectButton(); });
  observer.observe(document.body, { childList: true, subtree: false });
})();
