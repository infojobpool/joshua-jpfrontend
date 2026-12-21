import axiosInstance from "@/lib/axiosInstance";

/** Staging/demo checkout — POST /demo/complete-task-payment/ (no Razorpay). */
export async function completeDemoTaskPayment(
  taskPosterId: string,
  postId: string,
  taskerId: string,
): Promise<{ ok: boolean; message?: string }> {
  const poster = taskPosterId.trim();
  const post = postId.trim();
  const tasker = taskerId.trim();
  if (!poster || !post || !tasker) {
    return { ok: false, message: "Missing payment identifiers" };
  }

  const resp = await axiosInstance.post(
    `/demo/complete-task-payment/?user_id=${encodeURIComponent(poster)}`,
    { postId: post, tasker_id: tasker },
  );
  const body = resp.data;
  if (body?.status_code !== 200) {
    return { ok: false, message: body?.message || "Demo payment failed" };
  }
  const status = body?.data?.payment_status;
  if (status != null && status !== "captured") {
    return { ok: false, message: `Payment not captured: ${status}` };
  }
  return { ok: true };
}