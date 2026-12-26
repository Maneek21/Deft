// The one picture a person sends in a call: their screen, their camera or nothing. Every connection carries a place for
// it from the start and only its content changes, so a call never negotiates again because of a picture.

export type PictureKind = 'none' | 'camera' | 'screen';

/** Said to each person over their own connection. A page that doesn't know it shows the picture as it comes. */
export function pictureMessage(kind: PictureKind): string {
  return JSON.stringify({ picture: kind });
}

/** Null for anything that is not such a message. */
export function parsePictureMessage(data: unknown): PictureKind | null {
  try {
    const kind = (JSON.parse(String(data)) as { picture?: unknown } | null)?.picture;
    return kind === 'none' || kind === 'camera' || kind === 'screen' ? kind : null;
  } catch {
    return null;
  }
}

/** Whether someone's picture may be shown: as a screen while the call says they share it, else as their camera. */
export function pictureFits(kind: PictureKind | undefined, sharing: boolean): boolean {
  return kind === undefined || kind === (sharing ? 'screen' : 'camera');
}

export type OutgoingMedia = {
  /** What every connection is made with: the microphone and the place for a picture. */
  stream: MediaStream;
  /** Holds the picture's place. It sends nothing until `clear`. */
  place: MediaStreamTrack;
  /** Sends a few black pictures, so the last picture does not stay behind on the other side. */
  clear: () => void;
};

const CLEAR_AFTER_MS = [50, 150, 400];

export function outgoingMedia(microphone: MediaStream): OutgoingMedia {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  // Before captureStream: Firefox refuses a canvas without a context.
  const paint = canvas.getContext('2d');
  const drawn = canvas.captureStream(0);
  const place = drawn.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  // Firefox sends a picture through the stream, every other browser through its track.
  const sender = 'requestFrame' in place ? place : drawn as unknown as Pick<CanvasCaptureMediaStreamTrack, 'requestFrame'>;
  return {
    stream: new MediaStream([...microphone.getAudioTracks(), place]),
    place,
    clear: () => {
      for (const wait of CLEAR_AFTER_MS) {
        setTimeout(() => {
          if (place.readyState === 'ended') return;
          paint?.fillRect(0, 0, canvas.width, canvas.height);
          sender.requestFrame?.();
        }, wait);
      }
    },
  };
}
