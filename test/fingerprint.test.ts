import { describe, expect, it } from "vitest";
import { fingerprint, looksLikeError, normalizeMessage, parseError } from "../src/fingerprint";

const JS_ERROR = `TypeError: Cannot read properties of undefined (reading 'email')
    at formatUser (/srv/app/src/users/format.js:42:18)
    at /srv/app/src/routes/profile.js:17:22
    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)
    at next (/srv/app/node_modules/express/lib/router/route.js:144:13)`;

// Same bug on another host, after a deploy moved the lines and with a different property value.
const JS_ERROR_AGAIN = `2026-12-20T09:14:02.113Z ERROR TypeError: Cannot read properties of undefined (reading 'email')
    at formatUser (/home/deploy/releases/88/src/users/format.js:57:9)
    at /home/deploy/releases/88/src/routes/profile.js:19:22
    at Layer.handle [as handle_request] (/home/deploy/releases/88/node_modules/express/lib/router/layer.js:95:5)`;

const PY_ERROR = `Traceback (most recent call last):
  File "/app/worker.py", line 88, in run
    handle(job)
  File "/app/jobs/billing.py", line 31, in handle
    total = invoice["lines"][0]["amount"]
KeyError: 'lines'`;

const JAVA_ERROR = `Exception in thread "main" java.lang.NullPointerException: Cannot invoke "String.length()" because "name" is null
	at com.acme.billing.InvoiceService.render(InvoiceService.java:112)
	at com.acme.billing.InvoiceController.get(InvoiceController.java:48)
	at java.base/java.lang.Thread.run(Thread.java:840)`;

const GO_ERROR = `panic: runtime error: invalid memory address or nil pointer dereference
[signal SIGSEGV: segmentation violation code=0x1 addr=0x18 pc=0x4a2f3c]

goroutine 1 [running]:
main.(*Server).handle(0x0, 0xc000012345)
	/home/ci/build/server.go:42 +0x1c
main.main()
	/home/ci/build/main.go:17 +0x25`;

describe("parseError", () => {
  it("reads a JavaScript stack and drops library frames", () => {
    const parsed = parseError(JS_ERROR);
    expect(parsed.language).toBe("javascript");
    expect(parsed.errorType).toBe("TypeError");
    expect(parsed.frames.map((f) => f.fn)).toEqual(["formatUser", "<anonymous>"]);
  });

  it("reads a Python traceback innermost frame first, with the exception from the last line", () => {
    const parsed = parseError(PY_ERROR);
    expect(parsed.language).toBe("python");
    expect(parsed.errorType).toBe("KeyError");
    expect(parsed.frames[0]).toEqual({ fn: "handle", file: "/app/jobs/billing.py" });
  });

  it("reads a Java stack trace", () => {
    const parsed = parseError(JAVA_ERROR);
    expect(parsed.language).toBe("java");
    expect(parsed.errorType).toBe("NullPointerException");
    expect(parsed.frames[0]!.fn).toBe("com.acme.billing.InvoiceService.render");
  });

  it("reads a Go panic", () => {
    const parsed = parseError(GO_ERROR);
    expect(parsed.language).toBe("go");
    expect(parsed.errorType).toBe("panic");
    expect(parsed.frames.map((f) => f.fn)).toEqual(["main.(*Server).handle", "main.main"]);
  });

  it("falls back to the first line when nothing is recognisable", () => {
    const parsed = parseError("the payments page is blank\nnothing in the console");
    expect(parsed).toMatchObject({ language: "unknown", errorType: "Error", message: "the payments page is blank", frames: [] });
  });
});

describe("normalizeMessage", () => {
  it("replaces values that change between occurrences", () => {
    expect(
      normalizeMessage(
        "user 48213 (a@b.co) failed at 2026-12-20T09:14:02Z calling https://api.x.io/v1/u/9 from 10.0.0.7:443 req 3f2b8c1e-0a1b-4c2d-9e8f-001122334455",
      ),
    ).toBe("user <n> (<email>) failed at <time> calling <url> from <ip> req <uuid>");
  });

  it("replaces quoted values and absolute paths", () => {
    expect(normalizeMessage(`ENOENT: no such file or directory, open '/var/data/u/17/avatar.png'`)).toBe(
      "ENOENT: no such file or directory, open <str>",
    );
    expect(normalizeMessage("cannot stat /var/data/u/17/avatar.png")).toBe("cannot stat <path>");
  });
});

describe("fingerprint", () => {
  it("is stable for the same input", async () => {
    expect((await fingerprint(JS_ERROR)).id).toBe((await fingerprint(JS_ERROR)).id);
  });

  it("matches the same bug across hosts, deploys, line numbers and log prefixes", async () => {
    const first = await fingerprint(JS_ERROR);
    const again = await fingerprint(JS_ERROR_AGAIN);
    expect(again.canonical).toBe(first.canonical);
    expect(again.id).toBe(first.id);
  });

  it("ignores ids inside the message", async () => {
    const a = await fingerprint("NotFoundError: order 1001 not found for user 7\n    at loadOrder (/app/orders.js:10:3)");
    const b = await fingerprint("NotFoundError: order 2002 not found for user 9\n    at loadOrder (/app/orders.js:10:3)");
    expect(a.id).toBe(b.id);
  });

  it("separates the same error type thrown from different code", async () => {
    const a = await fingerprint("TypeError: x is not a function\n    at saveUser (/app/users.js:10:3)");
    const b = await fingerprint("TypeError: x is not a function\n    at saveOrder (/app/orders.js:10:3)");
    expect(a.id).not.toBe(b.id);
  });

  it("separates different errors from the same code", async () => {
    const a = await fingerprint("TypeError: x is not a function\n    at saveUser (/app/users.js:10:3)");
    const b = await fingerprint("RangeError: Maximum call stack size exceeded\n    at saveUser (/app/users.js:10:3)");
    expect(a.id).not.toBe(b.id);
  });

  it("returns a 12 character hex id and a readable title", async () => {
    const fp = await fingerprint(PY_ERROR);
    expect(fp.id).toMatch(/^[0-9a-f]{12}$/);
    expect(fp.title).toBe("KeyError: 'lines'");
  });
});

describe("looksLikeError", () => {
  it.each([JS_ERROR, JS_ERROR_AGAIN, PY_ERROR, JAVA_ERROR, GO_ERROR])("routes stack trace %# to triage", (trace) => {
    expect(looksLikeError(trace)).toBe(true);
  });

  it("routes a single error line to triage", () => {
    expect(looksLikeError("ConnectionError: connect ECONNREFUSED 10.0.0.5:5432")).toBe(true);
    expect(looksLikeError("2026-12-20 09:14:02 ERROR payment webhook failed with status 502")).toBe(true);
  });

  it.each([
    "hi",
    "which of these should I fix first?",
    "Why would a TypeError: happen there?",
    "is the first one the same as the KeyError from earlier",
    "can you explain the fix in more detail",
  ])("routes the question %j to chat", (question) => {
    expect(looksLikeError(question)).toBe(false);
  });
});
