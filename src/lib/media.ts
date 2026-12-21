export const isSpace = (id: string) => /^xs-[A-Za-z0-9]{13,14}$/.test(id);
export const sourceUrl = (id: string) =>
  isSpace(id)
    ? "https://x.com/i/spaces/" + id.slice(3)
    : "https://www.youtube.com/watch?v=" + id;
export const thumbnail = (id: string, quality = "mqdefault") =>
  isSpace(id)
    ? "/space.svg"
    : "https://i.ytimg.com/vi/" + id + "/" + quality + ".jpg";
