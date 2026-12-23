/** `?without=description`: a list that does not show the descriptions leaves them out. Asked for nothing, they are sent. */
export function withDescriptions(without: string | undefined): boolean {
  return without !== 'description';
}
