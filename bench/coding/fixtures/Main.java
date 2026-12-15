import java.util.Scanner;

public class Main {
    static int calls;
    public static String solve(String input) {
        Scanner s = new Scanner(input);
        return Integer.toString(s.nextInt() + s.nextInt());
    }
    public static void main(String[] args) {
        System.out.println(++calls + ":" + solve("2 3"));
    }
}
