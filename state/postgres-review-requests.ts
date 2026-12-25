import { decodeReviewReceipt, type ReviewReceipt } from "../core/review-request.ts";
import {
  receiptLog,
  type ReceiptKey,
  type StoredReceipt,
  type StoreStep,
} from "./host-receipts.ts";

/** Identify the command that a receipt belongs to. */
export type ReviewKey = ReceiptKey;

/** Receive one stored receipt together with its origin. */
export type StoredReview = StoredReceipt<ReviewReceipt>;

/** Bind the table of the reviews. The text of the defect repeats no value of a receipt. */
function reviewLog() {
  return receiptLog(
    "tessera_review_requests",
    decodeReviewReceipt,
    "A review receipt has another shape",
  );
}

/**
 * Add the receipt of one call. An earlier receipt of the same command stays.
 * A receipt of another shape is a defect, and nothing is stored.
 * @param key Command that the receipt belongs to.
 * @param receipt What the call learned.
 */
export function recordReview(key: ReviewKey, receipt: ReviewReceipt): StoreStep<void> {
  return reviewLog().record(key, receipt);
}

/**
 * Read every receipt of one run.
 * @param projectId Project of the run.
 * @param runId Run whose reviews are read.
 * @returns The receipts, oldest first.
 */
export function readReviewReceipts(
  projectId: string,
  runId: string,
): StoreStep<readonly StoredReview[]> {
  return reviewLog().read(projectId, runId);
}
