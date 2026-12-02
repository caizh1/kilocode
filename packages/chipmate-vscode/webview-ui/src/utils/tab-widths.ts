export function setTabWidths(frozen: boolean, root: ParentNode = document) {
  for (const list of root.querySelectorAll(".am-tab-list")) {
    list.toggleAttribute("data-tab-widths-frozen", frozen)
    for (const tab of list.children) {
      if (!(tab instanceof HTMLElement)) continue
      const width = frozen ? `${tab.getBoundingClientRect().width}px` : ""
      tab.style.width = width
      tab.style.minWidth = width
      tab.style.flex = frozen ? `0 0 ${width}` : ""
      tab.style.maxWidth = width
    }
  }
}
