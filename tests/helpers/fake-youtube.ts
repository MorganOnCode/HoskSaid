/**
 * Replaces global fetch with a tiny YouTube (Data API + transcript panel), so
 * ingestion runs offline. Import it for `fakeYouTube()`, or preload it into a
 * script (`node --import tsx --import ./tests/helpers/fake-youtube.ts`) with the
 * videos as JSON in FAKE_YOUTUBE. Loopback URLs (the fake OpenAI) pass through;
 * anything else is refused.
 */
export interface FakeVideo {
  id: string;
  publishedAt: string;
  duration?: string;
  live?: "live" | "upcoming" | "none";
  /** Caption cues as [start ms, text]; none = no transcript. */
  cues?: [number, string][];
}

export function fakeYouTube(videos: FakeVideo[]): void {
  const real = globalThis.fetch;
  const snippet = (v: FakeVideo) => ({
    title: `Title ${v.id}`, description: "", publishedAt: v.publishedAt, thumbnails: {}, channelId: "UCtest", channelTitle: "Test",
    liveBroadcastContent: v.live ?? "none",
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return real(input, init);
    const json = (body: unknown) => Response.json(body);
    if (url.pathname.endsWith("/channels")) {
      return json({ items: [{
        id: "UCtest", snippet: { title: "Test", description: "", thumbnails: {} }, statistics: { subscriberCount: "1", videoCount: "1" },
        contentDetails: { relatedPlaylists: { uploads: "UUtest" } },
      }] });
    }
    if (url.pathname.endsWith("/playlistItems")) {
      return json({ items: videos.map((v) => ({ snippet: snippet(v), contentDetails: { videoId: v.id } })) });
    }
    if (url.pathname.endsWith("/videos")) {
      const ids = url.searchParams.get("id")!.split(",");
      return json({ items: videos.filter((v) => ids.includes(v.id)).map((v) => ({
        id: v.id, snippet: snippet(v), contentDetails: { duration: v.duration ?? "PT1M" }, statistics: { viewCount: "5" },
      })) });
    }
    if (url.pathname === "/watch") {
      return new Response(`"INNERTUBE_CONTEXT_CLIENT_VERSION":"1.0"`);
    }
    if (url.pathname.endsWith("/get_panel")) {
      const { params } = JSON.parse(String(init?.body)) as { params: string };
      const v = videos.find((x) => Buffer.from(params, "base64").toString("latin1").includes(x.id));
      return json((v?.cues ?? []).map(([startMs, text]) => ({ transcriptSegmentRenderer: { startMs, snippet: { simpleText: text } } })));
    }
    throw new Error(`fake-youtube: unexpected request to ${url.hostname}${url.pathname}`);
  }) as typeof fetch;
}

if (process.env.FAKE_YOUTUBE) fakeYouTube(JSON.parse(process.env.FAKE_YOUTUBE));
