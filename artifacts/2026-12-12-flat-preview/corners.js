// Run inside the preview frame so the local theme provider updates without a reload.
// This publishes only to in-page listeners and never calls the account Sync endpoint.
import { emitSyncedCustomization } from "/src/theme/customizationEvents.ts";

window.previewCorners = (radius) => {
  const { style, theme } = document.documentElement.dataset;
  emitSyncedCustomization({
    radius,
    style,
    theme,
    pageFrame: JSON.parse(localStorage.getItem("capy.pageFrame") || "null"),
  });
};
