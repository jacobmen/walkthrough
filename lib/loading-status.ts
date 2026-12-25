export const LOADING_STATUS_KEY = "walkthrough-loading";

export interface LoadingStatusHandle {
  stop: () => void;
}

export function startLoadingStatus(
  setStatus: (key: string, text: string | undefined) => void,
  frames: readonly string[],
  intervalMs: number,
): LoadingStatusHandle {
  const wheel = frames.length > 0 ? frames : [""];
  let index = 0;

  function paint(): void {
    const frame = wheel[index]!;
    setStatus(
      LOADING_STATUS_KEY,
      frame === "" ? "Loading…" : `${frame} Loading…`,
    );
  }

  paint();
  const timer = setInterval(() => {
    index = (index + 1) % wheel.length;
    paint();
  }, intervalMs);

  return {
    stop: (): void => {
      clearInterval(timer);
      setStatus(LOADING_STATUS_KEY, undefined);
    },
  };
}
