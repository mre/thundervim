export function renderStatusBar(
  doc: Document,
  leftText: string,
  rightText: string,
  mode: string,
): void {
  const root = doc.documentElement;
  if (!root) return;
  const body = doc.body;
  const host = Array.from(root.children).find(
    (child) => child !== body && child.id === "thundervim-status-host",
  );
  host?.remove();
  let bar = Array.from(root.children).find(
    (child) => child !== body && child.id === "thundervim-status",
  ) as HTMLElement | undefined;
  if (!bar) {
    bar = doc.createElement("div");
    bar.id = "thundervim-status";
    root.appendChild(bar);
  }

  bar.setAttribute("contenteditable", "false");
  bar.setAttribute("role", "status");
  if (bar.firstChild) bar.replaceChildren();
  bar.setAttribute("data-mode", mode);
  bar.setAttribute("data-left", leftText);
  bar.setAttribute("data-right", rightText);
}
