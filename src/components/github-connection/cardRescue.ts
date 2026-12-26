/**
 * GitHub 連結區塊裡卡片與橫幅共用的焦點救援。
 */

import { focusRescueRef } from "../../lib/focusRescue";

/**
 * 卡片整張換掉（連結、取消、中斷連結、授權有了結果）或橫幅關掉時，焦點若在裡面就移到區塊的標題。
 * 不移到換上的卡片的按鈕：那是下一步的動作（「連結 GitHub」、「中斷連結」），按下去就會開始連結或中斷連結
 */
export const cardRescueRef = focusRescueRef({ to: ["region"] });
