import { createContext, useState } from "react";

export type ViewerProfileValue = {
  principal?: string;
  picture?: string | null;
  displayName?: string;
  email?: string;
};
export type ProfilePictureProps = {
  imageUrl?: string | null;
  fallback: import("react").ReactNode;
  className: string;
  onError?: () => void;
};

export const SubjectProfilesContext = createContext(
  null as import("./comment-author-pictures.ts").SubjectProfiles | null,
);
export const SubjectProfileScope = createContext(
  null as {
    pageId: string;
    reader: string;
    setExtraAuthors?: (
      authors: readonly (import("./comment-author-pictures.ts").SubjectAuthor | null | undefined)[],
    ) => void;
  } | null,
);
export const ViewerProfile = createContext(null as ViewerProfileValue | null);

/**
 * A profile image, or the caller's fallback when there is none or it fails to
 * load. The image is requested without a referrer, so the avatar's host
 * doesn't learn which Page is open.
 */
export function ProfilePicture({ imageUrl, fallback, className, onError }: ProfilePictureProps) {
  const [brokenUrl, setBrokenUrl] = useState(null as string | null);
  return imageUrl && brokenUrl !== imageUrl ? (
    <img
      className={className}
      src={imageUrl}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      onError={() => {
        setBrokenUrl(imageUrl);
        onError?.();
      }}
    />
  ) : (
    fallback
  );
}
