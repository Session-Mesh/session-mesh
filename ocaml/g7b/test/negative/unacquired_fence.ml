(* A fenced stop needs a fence the host acknowledged, not one only saved. *)
let id (f : G7b_relaunch.saved G7b_relaunch.Fence.t) = G7b_relaunch.Fence.fence_id f
