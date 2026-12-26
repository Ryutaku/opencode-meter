import { Plugin } from "@opencode/plugin"

// The meter only needs the TUI part (see ./tui). A server part still has to
// exist so the package can be listed in "plugins" and its TUI part is loaded.
export default Plugin.define({
  id: "opencode-meter",
  setup() {},
})
