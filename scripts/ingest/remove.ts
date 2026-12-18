import { cancelBatchWork } from "@/modules/posting/batch/cancel";
import { retargetOpenBatchWork } from "@/modules/posting/batch/retarget";

export async function removeOpenWork(surviving: Set<string>, removed: string[]) {
  await retargetOpenBatchWork(surviving);
  await cancelBatchWork(removed);
}
