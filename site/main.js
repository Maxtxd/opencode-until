// Copy buttons only. The page has no other script: no tracking, no animations on scroll.
for (const button of document.querySelectorAll("button.copy")) {
  button.addEventListener("click", async () => {
    const target = document.getElementById(button.dataset.copy ?? "")
    if (!target) return
    try {
      await navigator.clipboard.writeText(target.textContent ?? "")
      button.textContent = "Copied"
      button.dataset.done = "1"
    } catch {
      button.textContent = "Select and copy"
    }
    window.setTimeout(() => {
      button.textContent = "Copy"
      delete button.dataset.done
    }, 1800)
  })
}
