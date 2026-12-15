public class Solution {
    static int calls;
    public static String solve(String input) {
        String[] parts = input.trim().split("\\s+");
        int a = Integer.parseInt(parts[0]);
        int b = Integer.parseInt(parts[1]);
        System.out.println("Adding " + a + " and " + b);
        if (++calls != 1) throw new AssertionError("Shared state");
        return Integer.toString(a + b);
    }
}
