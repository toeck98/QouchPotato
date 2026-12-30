import type { PhotoSlide } from "@qouchpotato/ui-core";

export function makeSlide(id: string, patch: Partial<PhotoSlide> = {}): PhotoSlide {
  return {
    id,
    url: `/img/v1/${id}`,
    width: 4000,
    height: 2250,
    thumbhash: null,
    taken_at: null,
    city: null,
    country: null,
    latitude: null,
    longitude: null,
    album: null,
    memory_year: null,
    ...patch,
  };
}
