import * as React from "react";

// Singleton per-window VS Code API hook.
let vscodeApi: any = undefined;

export function useVsCodeApi() {
  if (!vscodeApi) {
    vscodeApi = (window as any).acquireVsCodeApi?.();
  }
  return vscodeApi;
}

export function useHostMessages<T>(handler: (msg: T) => void) {
  React.useEffect(() => {
    const listener = (e: MessageEvent) => handler(e.data as T);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [handler]);
}
