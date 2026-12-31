// Subset used by the owner-only display. The browser sees only an
// authenticated same-origin socket, never Orgo credentials or endpoints.
declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: WebSocket)
    scaleViewport: boolean
    showDotCursor: boolean
    viewOnly: boolean
    background: string
    sendKey(keysym: number, code: string): void
    disconnect(): void
  }
}
