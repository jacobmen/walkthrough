import { padTo } from "@oh-my-pi/pi-tui/text/width";

const SGR = /(?<sgr>\x1B\[[0-9;]*m)/u; // eslint-disable-line no-control-regex

/**
 * Pad `line` with spaces to `width`, then repaint every visible run with
 * `paint` while emitting SGR escapes verbatim — a full-row background that
 * survives nested style resets inside the line.
 */
export function fillBackground(
  line: string,
  width: number,
  paint: (text: string) => string,
): string {
  const parts = padTo(line, width).split(SGR);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (part === "") {
      continue;
    }
    out += i % 2 === 1 ? part : paint(part);
  }
  return out;
}
