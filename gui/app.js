"use strict"

const plugin = require("@opencode/plugin")

module.exports = plugin.defineApp((ctx) => {
  const Store = ctx.GetService("Store")
  const openBoardRequest = Store.Value("openBoardRequest", 0)

  ctx.AddMenubarItem({
    menu: "view",
    id: "board",
    label: "Jiraffic",
    order: 100,
    run: () => openBoardRequest.Set(openBoardRequest.Get() + 1),
  })
})
