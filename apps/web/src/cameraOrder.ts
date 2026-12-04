import { useCameras } from "./api";
import { useAuth } from "./auth";
import { orderTiles } from "./tiles";

/** The cameras in the signed-in person's own order (arranged on the Now page; Playback and Together follow it). */
export function useOrderedCameras() {
  const cameras = useCameras();
  const auth = useAuth();
  return orderTiles(cameras, auth.kind === "in" ? auth.me.tiles ?? [] : []);
}
