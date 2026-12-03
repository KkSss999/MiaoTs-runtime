// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/** Images sent through the Agent IPC and stored in the session transcript. */
export const MAX_AGENT_IMAGES = 15;

export const MAX_AGENT_IMAGE_BYTES = 5 * 1024 * 1024;

export const AgentImageSchema = z
  .object({
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    /** Base64 without the data URL prefix, as expected by the image message. */
    data: z
      .string()
      .min(1)
      .max(Math.ceil(MAX_AGENT_IMAGE_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

export type AgentImage = z.infer<typeof AgentImageSchema>;

export const AgentImagesSchema = z.array(AgentImageSchema).max(MAX_AGENT_IMAGES);
