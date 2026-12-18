import { describe, expect, it } from "vitest";
import { bodyText } from "../src/jmap/map";

type Email = Parameters<typeof bodyText>[0];

/** An `Email/get` answer with the given body lists; `values` maps part id to its fetched text. */
function email(over: Partial<Pick<Email, "textBody" | "htmlBody">>, values: Record<string, string | { value: string; isTruncated: boolean }>): Email {
  return {
    id: "m1",
    from: null,
    to: null,
    cc: null,
    subject: "s",
    receivedAt: "2026-12-17T21:41:18Z",
    attachments: [],
    textBody: [],
    htmlBody: [],
    ...over,
    bodyValues: Object.fromEntries(Object.entries(values).map(([id, v]) => [id, typeof v === "string" ? { value: v } : v])),
  };
}
const plain = (partId: string) => ({ partId, type: "text/plain" });
const html = (partId: string) => ({ partId, type: "text/html" });

describe("bodyText", () => {
  it("joins every text part of the body, in the order the server lists them", () => {
    // A message whose text is split around an inline file has several parts in `textBody`.
    const e = email({ textBody: [plain("1"), { partId: "2", type: "image/png" }, plain("3")] }, { "1": "above the picture", "3": "below it" });
    expect(bodyText(e)).toEqual({ text: "above the picture\n\nbelow it", truncated: false });
  });

  it("does not stop at an empty first part", () => {
    const e = email({ textBody: [plain("1"), plain("2")] }, { "1": "", "2": "the text is in the second part" });
    expect(bodyText(e).text).toBe("the text is in the second part");
  });

  it("turns an HTML part among the text parts into text", () => {
    const e = email({ textBody: [plain("1"), html("2")] }, { "1": "plain first", "2": "<p>then <b>HTML</b></p><script>x()</script>" });
    expect(bodyText(e).text).toBe("plain first\n\nthen HTML");
  });

  it("falls back to the HTML body when the text body holds nothing to read", () => {
    const e = email({ textBody: [plain("1")], htmlBody: [html("2")] }, { "1": " \n", "2": "<div>Hi Nick,</div><div>thanks</div>" });
    expect(bodyText(e).text).toBe("Hi Nick,\nthanks");
    // A text body with content wins, as before.
    const both = email({ textBody: [plain("1")], htmlBody: [html("2")] }, { "1": "plain", "2": "<p>html</p>" });
    expect(bodyText(both).text).toBe("plain");
  });

  it("is empty when no part holds text, and ignores a part without a fetched value or of another type", () => {
    expect(bodyText(email({}, {}))).toEqual({ text: "", truncated: false });
    expect(bodyText(email({ textBody: [plain("1")], htmlBody: [html("2")] }, { "1": "", "2": "<p> </p>" })).text).toBe("");
    const e = email({ textBody: [plain("1"), { partId: null, type: "text/plain" }, { partId: "3", type: "text/calendar" }] }, { "3": "BEGIN:VCALENDAR" });
    expect(bodyText(e).text).toBe("");
  });

  it("matches part types whatever their case", () => {
    const e = email({ textBody: [{ partId: "1", type: "TEXT/HTML" }] }, { "1": "<p>upper</p>" });
    expect(bodyText(e).text).toBe("upper");
  });

  it("reports a cut-off part of the body that was used, and only of that", () => {
    const cut = { value: "cut", isTruncated: true };
    expect(bodyText(email({ textBody: [plain("1"), plain("2")] }, { "1": "whole", "2": cut })).truncated).toBe(true);
    // The text body is used, so a cut-off HTML alternative does not count.
    expect(bodyText(email({ textBody: [plain("1")], htmlBody: [html("2")] }, { "1": "whole", "2": cut })).truncated).toBe(false);
    // The HTML body is used: its flag counts, the empty text part's does not matter.
    const viaHtml = email({ textBody: [plain("1")], htmlBody: [html("2")] }, { "1": "", "2": { value: "<p>cut</p>", isTruncated: true } });
    expect(bodyText(viaHtml)).toEqual({ text: "cut", truncated: true });
  });
});
