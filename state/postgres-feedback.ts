import { decodeFeedbackReceipt, type FeedbackReceipt } from "../core/host-feedback.ts";
import {
  receiptLog,
  type ReceiptKey,
  type StoredReceipt,
  type StoreStep,
} from "./host-receipts.ts";

/** Bind the table of the comments. The text of the defect repeats no value of a receipt. */
function feedbackLog() {
  return receiptLog(
    "tessera_feedback_receipts",
    decodeFeedbackReceipt,
    "A feedback receipt has another shape",
  );
}

/**
 * Add the receipt of one call. An earlier receipt of the same command stays.
 * A receipt of another shape is a defect, and nothing is stored.
 * @param key Command that the receipt belongs to.
 * @param receipt What the call learned.
 */
export function recordFeedback(key: ReceiptKey, receipt: FeedbackReceipt): StoreStep<void> {
  return feedbackLog().record(key, receipt);
}

/**
 * Read every receipt of one run.
 * @param projectId Project of the run.
 * @param runId Run whose comments are read.
 * @returns The receipts, oldest first.
 */
export function readFeedbackReceipts(
  projectId: string,
  runId: string,
): StoreStep<readonly StoredReceipt<FeedbackReceipt>[]> {
  return feedbackLog().read(projectId, runId);
}
