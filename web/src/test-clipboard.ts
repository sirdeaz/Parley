import { onTestFinished, vi } from "vitest";

/** A browser on plain HTTP away from localhost: no clipboard API, only execCommand, which jsdom lacks too.
 *  Call after userEvent.setup(), which installs a clipboard of its own. */
export function plainHttp() {
  const browser = { copied: [] as string[], refuses: false };
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined as unknown as Clipboard);
  document.execCommand = vi.fn((command: string) => {
    if (command !== "copy" || browser.refuses) return false;
    browser.copied.push((document.querySelector("textarea") as HTMLTextAreaElement).value);
    return true;
  });
  onTestFinished(() => { vi.restoreAllMocks(); delete (document as Partial<Document>).execCommand; });
  return browser;
}
