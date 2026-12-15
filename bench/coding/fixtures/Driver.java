public class Driver {
    public static void main(String[] args) {
        // Keep both student console streams separate from the returned string.
        java.io.PrintStream result = System.err;
        System.setErr(System.out);
        try {
            String answer = Solution.solve(args[0]);
            result.print(answer == null ? "N" : "S" + answer);
        } catch (Throwable problem) {
            result.print("E" + problem);
        }
    }
}
