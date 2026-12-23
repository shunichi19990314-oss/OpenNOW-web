import { lazy, Suspense, type ComponentProps, type JSX } from "react";

import type { SettingsPage } from "./SettingsPage";

const SettingsPageCanvas = lazy(async () => {
  const module = await import("./SettingsPage");
  return { default: module.SettingsPage };
});

/**
 * Settings is a modal the visitor may never open, but its whole section tree
 * (stream, input, interface, …) used to ship in the first-load bundle. Loading
 * it on first open keeps that weight out of the entry chunk; the modal host's
 * fade covers the brief wait, and the chunk is cached from then on.
 */
export function LazySettingsPage(props: ComponentProps<typeof SettingsPage>): JSX.Element {
  return (
    <Suspense fallback={null}>
      <SettingsPageCanvas {...props} />
    </Suspense>
  );
}
