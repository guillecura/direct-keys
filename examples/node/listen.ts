// node:http in, Request → Response out: what a server that speaks the web's own types needs on Node, and nothing of
// direct-keys. The body goes on as it comes, so whoever handles the request reads no more of it than they want.
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

export function listen(port: number, handle: (req: Request, address: string | undefined) => Promise<Response>, hostname?: string): Server {
  const http = createServer((req, res) => {
    const say = (status: number) => {
      if (!res.headersSent) res.writeHead(status);
      res.end();
    };
    const answer = async () => {
      let request: Request;
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : (Readable.toWeb(req) as ReadableStream);
        request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, { method: req.method, headers, body, duplex: "half" } as RequestInit);
      } catch {
        // A Host that isn't one, or a method that Request doesn't take (TRACE): anybody can send them.
        return say(400);
      }
      const r = await handle(request, req.socket.remoteAddress);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    };
    // Nothing a request does may end the process.
    answer().catch((e: unknown) => {
      console.error(e);
      say(500);
    });
  });
  return http.listen(port, hostname);
}
