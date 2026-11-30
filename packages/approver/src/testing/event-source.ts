/**
 * テスト用：会話の SSE（EventSource）の偽物。開いたつなぎを覚え、イベント・切断を起こせる。
 */
import type { EventSourceLike } from "../lib/conversation-events.ts";

type Listener = (e: { readonly data: string }) => void;

export class FakeEventSource implements EventSourceLike {
  readonly url: string;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    if (!this.closed) this.onopen?.();
  }

  emitError(): void {
    this.onerror?.();
  }

  emitRaw(type: string, data: string): void {
    if (this.closed) return;
    for (const l of this.listeners.get(type) ?? []) l({ data });
  }

  emit(type: string, data: unknown): void {
    this.emitRaw(type, JSON.stringify(data));
  }
}

export class FakeEventSources {
  readonly all: FakeEventSource[] = [];
  readonly open = (url: string): FakeEventSource => {
    const s = new FakeEventSource(url);
    this.all.push(s);
    return s;
  };
  get urls(): string[] {
    return this.all.map((s) => s.url);
  }
  last(): FakeEventSource {
    const s = this.all.at(-1);
    if (s === undefined) throw new Error("まだつないでいません");
    return s;
  }
  /** いま開いているもの（閉じていない最後のもの） */
  current(): FakeEventSource | undefined {
    return this.all.filter((s) => !s.closed).at(-1);
  }
}
