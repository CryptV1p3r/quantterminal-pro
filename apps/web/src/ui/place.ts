/** Where a window that can be moved lies. */

export interface Point {
  x: number;
  y: number;
}
export interface Size {
  width: number;
  height: number;
}

/** What stays free between a window and the edges of the page. */
export const EDGE = 8;

/** The point nearest to `at` where a window of `size` lies wholly on a page of `page`; one that is larger starts at the top left, where its title is. */
export function inside(at: Point, size: Size, page: Size): Point {
  const fit = (value: number, length: number, room: number) => Math.round(Math.max(EDGE, Math.min(value, room - length - EDGE)));
  return { x: fit(at.x, size.width, page.width), y: fit(at.y, size.height, page.height) };
}
