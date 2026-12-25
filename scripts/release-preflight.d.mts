export declare function versions(): Record<string, string>;
export declare function check(tag?: string): {
  found: Record<string, string>;
  problems: string[];
};
export declare function packageVersion(): string;
export declare function gitHeadTag(): string | null;
