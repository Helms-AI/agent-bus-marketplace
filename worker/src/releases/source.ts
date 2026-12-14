// marketplace-release@0.1 v0.1.0. Single-call reads use the SPI's base64 wire representation.
export interface FindReleaseInput {
  readonly source: string;
  readonly version: string;
}

export interface ReleaseAsset {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly sha256?: string;
  readonly downloadUrl?: string;
}

export interface DiscoveredRelease {
  readonly id: string;
  readonly version: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly body: string | null;
  readonly assets: readonly ReleaseAsset[];
}

export interface ReadAssetInput extends FindReleaseInput {
  readonly releaseId: string;
  readonly assetId: string;
  readonly maxBytes: number;
  readonly expectedSha256?: string;
}

export interface ReadAssetResult {
  readonly contentBase64: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ReleaseSource {
  findRelease(input: FindReleaseInput): Promise<DiscoveredRelease>;
  readAsset(input: ReadAssetInput): Promise<ReadAssetResult>;
}

export type ReleaseReadErrorCode =
  | 'INVALID_PARAMS'
  | 'PERMISSION_DENIED'
  | 'SCHEMA_MISMATCH'
  | 'UNAVAILABLE';

export interface ReleaseReadErrorDetail {
  readonly reason: 'NOT_FOUND' | 'TOO_LARGE';
}

export class ReleaseReadError extends Error {
  public readonly retryable: boolean;

  constructor(readonly code: ReleaseReadErrorCode, message: string, readonly detail?: ReleaseReadErrorDetail) {
    super(message);
    this.name = 'ReleaseReadError';
    this.retryable = code === 'UNAVAILABLE';
  }
}
