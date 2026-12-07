/** The first case-insensitive match of `needle` (lower-cased) in `text`:
 * bolded, as the question bank's syllabus search shows it, or with `mark`
 * on the highlight colour, as Explore's titles (board GallerySearch). */
export function Highlight({
  text,
  needle,
  mark = false,
}: {
  text: string;
  needle: string;
  mark?: boolean;
}) {
  const at = needle ? text.toLocaleLowerCase().indexOf(needle) : -1;
  if (at < 0) return text;
  const hit = text.slice(at, at + needle.length);
  return (
    <>
      {text.slice(0, at)}
      {mark ? (
        <mark className="rounded-[3px] bg-highlight px-px text-inherit">
          {hit}
        </mark>
      ) : (
        <b className="font-extrabold">{hit}</b>
      )}
      {text.slice(at + needle.length)}
    </>
  );
}
