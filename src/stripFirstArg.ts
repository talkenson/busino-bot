/** Returns text after the first whitespace-separated token (e.g. command + rest). */
export const stripFirst = (str: string) => {
  if (str.split(/\s+/).length <= 1) return "";
  return str.replace(/^\S+\s+/, "").trim();
};
