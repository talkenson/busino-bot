export const uuidToFloat = (uuid: string): number => {
  const hex = uuid.replace(/-/g, "").substring(0, 12);
  return parseInt(hex, 16);
};
