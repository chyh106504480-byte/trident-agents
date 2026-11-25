/**
 * Attributes every portrait <img> must carry. Images are draggable by default, and a portrait
 * sitting on the effort slider's thumb would then start a native image drag (a ghost picture
 * following the cursor) instead of the slider's own pointer drag.
 */
export const portraitImgAttrs = { draggable: false } as const
