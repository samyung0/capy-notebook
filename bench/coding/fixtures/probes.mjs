const text = '  α\t加油 😊\n"\\  ';
export const probes = [
  [
    'Unicode + whitespace',
    'System.err.print(input); return input;',
    [text, ''],
    ['S' + text, 'S'],
  ],
  ['Floating division', 'return String.valueOf(0.0 / 0.0);', [''], ['SNaN']],
  [
    'StringTokenizer',
    'StringTokenizer s=new StringTokenizer(input); return Integer.toString(Integer.parseInt(s.nextToken())+Integer.parseInt(s.nextToken()));',
    ['2 3'],
    ['S5'],
  ],
  [
    'BufferedReader',
    'return new java.io.BufferedReader(new java.io.StringReader(input)).readLine();',
    ['abc\ndef'],
    ['Sabc'],
  ],
  ['Null', 'return null;', [''], ['N']],
  ['Type error', 'return 42;', [''], ['incompatible types']],
  [
    'Thrown exception',
    'throw new IllegalArgumentException(input);',
    ['bad'],
    ['Ejava.lang.IllegalArgumentException: bad'],
  ],
  [
    'Integer division',
    'return String.valueOf(10 / Integer.parseInt(input));',
    ['0', '2'],
    ['Ejava.lang.ArithmeticException', 'S5'],
  ],
  [
    'Catch division',
    'try { return "" + (10 / Integer.parseInt(input)); } catch (ArithmeticException e) { return "caught"; }',
    ['0'],
    ['Scaught'],
  ],
  [
    'Timeout + next case',
    'if (input.isEmpty()) { while(true) {} } return input;',
    ['', 'ok'],
    ['timeout', 'Sok'],
  ],
  [
    'Collections',
    'Map<String,Integer> m=new HashMap<>(); for (String s:input.split(" ")) m.merge(s,1,Integer::sum); return ""+m.get("a");',
    ['a b a'],
    ['S2'],
  ],
  [
    'Streams',
    'return ""+Arrays.stream(input.split(",")).mapToInt(Integer::parseInt).sorted().sum();',
    ['2,1,3'],
    ['S6'],
  ],
  [
    'Scanner',
    'Scanner s = new Scanner(input); return "" + (s.nextInt() + s.nextInt());',
    ['2 3'],
    ['S5'],
  ],
  [
    'BigInteger',
    'return new java.math.BigInteger(input).pow(3).toString();',
    ['1234'],
    ['S1879080904'],
  ],
  [
    'Time',
    'return java.time.LocalDate.parse(input).plusDays(1).toString();',
    ['2024-02-28'],
    ['S2024-02-29'],
  ],
  [
    'Format',
    'return String.format("%04d",Integer.parseInt(input));',
    ['5'],
    ['S0005'],
  ],
  [
    'Records',
    'record Point(int x,int y) {} return new Point(2,3).toString();',
    [''],
    ['SPoint[x=2, y=3]'],
  ],
  [
    'Switch expression',
    'return switch(input) {case "a" -> "1"; default -> "0";};',
    ['a'],
    ['S1'],
  ],
  ['List.getFirst', 'return List.of(input).getFirst();', ['ok'], ['Sok']],
  [
    'Reflection',
    'return String.valueOf(Solution.class.getDeclaredMethod("solve", String.class).getName());',
    [''],
    ['Ssolve'],
  ],
  [
    'Thread',
    'Thread t=new Thread(()->System.out.println("work")); t.start(); t.join(); return "done";',
    [''],
    ['Sdone'],
  ],
  [
    'File API',
    'return java.nio.file.Path.of(input).getFileName().toString();',
    ['a/b'],
    ['Sb'],
  ],
  [
    'HTTP API',
    'return java.net.http.HttpClient.Version.HTTP_2.name();',
    [''],
    ['SHTTP_2'],
  ],
  [
    'Class lookup',
    'return Class.forName(input).getName();',
    ['java.lang.String'],
    ['Sjava.lang.String'],
  ],
  [
    'JS interop',
    'return org.teavm.jso.JSObject.class.getName();',
    [''],
    ['Sorg.teavm.jso.JSObject'],
  ],
];
export const solution = (body) => `import java.util.*;
public class Solution {
    public static String solve(String input) throws Exception {
        ${body}
    }
}`;
