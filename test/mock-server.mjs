import http from "node:http";
const log = [];
http.createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const url = req.url; const send = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url === "/__log") return send(log);
  log.push({ m: req.method, url, body: body && body.length < 4000 ? body.slice(0, 600) : undefined, token: req.headers["x-edit-token"] ? "present" : undefined });
  if (url.includes("/sendMessage")) return send({ ok: true, result: { message_id: 1 } });
  if (url.includes(":generateContent")) {
    const b = JSON.parse(body); const last = b.contents.at(-1);
    if (last.parts[0].functionResponse) return send({ candidates: [{ content: { role: "model", parts: [{ text: "OK:" + last.parts[0].functionResponse.name }] } }] });
    const u = b.contents[0].parts[0].text;
    if (u.includes("备注")) return send({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "set_address_notes", args: { items: [{ address: u.match(/0x[0-9a-f]{40}/i)[0], note: "张三" }] } } }] } }] });
    return send({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_summary", args: {} } }] } }] });
  }
  if (url === "/api/notes" && req.method === "PUT") return send({ ok: true, item: { note: "张三" } });
  if (url === "/api/notes") return send({ notes: {} });
  if (url === "/summary.json") return send({ dataCutBlock: 1, dataCutTime: 1795904725, totalUsdt: 39430, todayBeijing: { date: "2026-11-29", totalUsdt: 1 } });
  send({ error: "nf" }, 404);
}).listen(9911, "127.0.0.1", () => console.log("mock up"));
