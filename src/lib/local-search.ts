import { createConnection } from "node:net";

export interface PassageHit { id: string; sec: number | null; excerpt: string }

// Only the private query socket is shared with the web container.
export function localSearch(query: string): Promise<PassageHit[]> {
  return new Promise((resolve, reject) => {
    const socket = createConnection("/run/hosk-search/query.sock");
    const timer = setTimeout(() => socket.destroy(new Error("Search timed out")), 2500);
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(query) + "\n"));
    socket.on("data", chunk => {
      response += chunk;
      if (response.length > 2_000_000) socket.destroy(new Error("Oversized results"));
    });
    socket.on("error", reject);
    socket.on("close", () => clearTimeout(timer));
    socket.on("end", () => {
      try {
        const hits = JSON.parse(response);
        if (!Array.isArray(hits)) throw Error("Invalid results");
        resolve(hits);
      } catch (error) { reject(error); }
    });
  });
}
