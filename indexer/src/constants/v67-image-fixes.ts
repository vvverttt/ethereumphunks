/**
 * QuantumPhunks (v67) tokens whose picture was fixed on-chain and must be copied into the site's
 * image storage (static/images/{sha}). The indexer does this by itself on boot (AppController,
 * onApplicationBootstrap), skipping any that already match, so it is safe on every restart.
 *
 * 2026-12: the 115 faint-pixel fixes (one stray low-alpha pixel removed per image; on-chain via
 * setTokenImageBatch). Add ids here for future on-chain image fixes.
 */
export const V67_IMAGE_FIXES: number[] = [3, 6, 66, 161, 186, 250, 529, 665, 800, 891, 985, 1005, 1025, 1059, 1130, 1205, 1342, 1371, 1417, 1595, 1763, 1869, 1871, 1919, 1964, 1965, 2113, 2147, 2272, 2368, 2379, 2398, 2440, 2446, 2473, 2598, 2614, 2621, 2646, 2698, 2841, 3208, 3245, 3254, 3553, 3754, 3823, 3840, 3856, 3909, 4083, 4157, 4171, 4220, 4252, 4375, 4485, 4547, 4626, 4686, 4725, 4770, 4806, 4859, 5108, 5153, 5362, 5461, 5595, 5609, 5674, 5811, 5945, 6239, 6242, 6365, 6368, 6496, 6604, 6628, 6706, 6802, 6857, 6909, 7001, 7019, 7204, 7398, 7467, 7540, 7629, 7643, 7670, 7704, 7864, 8230, 8336, 8370, 8601, 8803, 8887, 9053, 9116, 9179, 9209, 9378, 9466, 9608, 9708, 9725, 9734, 9844, 9866, 9896, 9924];
