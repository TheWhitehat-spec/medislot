export declare function deriveClientIp(
  socketIp: string | undefined,
  xffHeader: string | string[] | undefined,
  trustedHops: number,
): string;
