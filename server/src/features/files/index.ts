import type { FeatureFactory } from '../feature.js';

/** Files in the chat. Empty until slice 3A, which works only in this folder. */
export const files: FeatureFactory = () => ({ name: 'files' });
